"""Persistent JSON-lines bridge between the Superkevin extension and tinykev."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import traceback
from typing import Any

PREFIX = "SUPERKEVIN "
OVERRIDE_QUESTION = {
    "type": "choice",
    "instructions": (
        "Is the previousRequest still good enough for the currentLine, or must the editor send a new "
        "request? Compare both the requested action and the code or section being discussed."
    ),
    "criteria": {
        "reuse": (
            "Reuse the previous request. Only wording, politeness, emphasis, or formatting changed, such "
            "as 'write busy beaver' to 'write busy beaver, please; make no mistakes'."
        ),
        "override": (
            "Send a new request because the desired output materially changed, such as 'generate noise' "
            "to 'generate noise using Perlin', or because the user asks about or wants changes to a "
            "different function, code, or document section—including any follow-up."
        ),
    },
}
QUESTIONS = {
    "action": {
        "type": "choice",
        "instructions": "What should the editor do with the current line?",
        "criteria": {
            "none": (
                "Do nothing. The current line is finished ordinary code, normal document prose, or needs "
                "no AI action."
            ),
            "autocomplete": (
                "Generate or complete code or text with inline tab autocomplete. Use for implementation "
                "or writing requests, pseudocode, or incomplete code."
            ),
            "chat": (
                "Start a background chat to answer a question, comparison, or explanation request about "
                "existing code or text, including follow-up questions. Do not generate code."
            ),
        },
    },
    "autocomplete": {
        "type": "noul",
        "instructions": "Does the user want tab autocomplete now? Should an AI write or complete code at the cursor?",
        "criteria": {
            "false": (
                "No. The line is finished valid code, ordinary document prose, or only asks for an explanation."
            ),
            "true": (
                "Yes. The line explicitly asks for implementation or writing, is pseudocode to replace, "
                "or is incomplete code needing completion."
            ),
        },
    },
    "backgroundQuestion": {
        "type": "noul",
        "instructions": (
            "Is the user asking a question, comparison, or follow-up about existing code or document text "
            "that should be answered in a background chat conversation instead of completion?"
        ),
        "criteria": {
            "false": "No chat is needed; this is ordinary code, normal prose, or a request to generate content.",
            "true": (
                "Send this question or follow-up to chat to explain, compare, or answer about existing "
                "code or text."
            ),
        },
    },
    "agentTask": {
        "type": "noul",
        "instructions": (
            "Is the user asking a coding agent to refactor, shorten, rewrite, fix, test, or modify "
            "existing code or document text (rather than ordinary code or a read-only explanation question)?"
        ),
        "criteria": {
            "false": (
                "No agent edit task; this is ordinary code, normal prose, a read-only question, or a "
                "simple local tab completion."
            ),
            "true": (
                "Yes; run a coding agent task to modify, refactor, shorten, or test existing code or "
                "text, including follow-ups applying a similar change to another function or section."
            ),
        },
    },
    "chatMode": {
        "type": "choice",
        "instructions": (
            "If this line is sent to chat, is it a read-only question/explanation (ask) or an editing "
            "or refactoring task for an agent to modify files (agent)?"
        ),
        "criteria": {
            "ask": "Read-only question asking for an explanation, summary, analysis, or comparison without changing files.",
            "agent": "Actionable task asking an agent to edit, refactor, shorten, rewrite, fix, or test existing code or text.",
        },
    },
    "replaceCurrentLine": {
        "type": "noul",
        "instructions": (
            "If inline completion is wanted, should the entire current line be deleted and replaced "
            "by the generated content?"
        ),
        "criteria": {
            "false": "Keep the current line because it contains real code or document content needed for the file.",
            "true": (
                "Delete the whole line because it is only a comment, natural-language instruction, "
                "pseudocode, or standalone question."
            ),
        },
    },
}

NEW_CONVERSATION_CRITERION = (
    "Start a brand-new conversation because this request is about a different topic, unrelated file, "
    "or separate task from all existing conversations."
)


def emit(message: dict[str, Any]) -> None:
    print(PREFIX + json.dumps(message, separators=(",", ":")), flush=True)


MAX_CACHED_INPUT_SHAPES = 16


def _trim_kev_caches(kev: Any) -> None:
    in_bufs = getattr(kev, "_in_bufs", None)
    if isinstance(in_bufs, dict) and len(in_bufs) > MAX_CACHED_INPUT_SHAPES:
        in_bufs.clear()


def decide(tok: Any, kev: Any, state: dict[str, Any], max_context: int) -> dict[str, Any]:
    from tinykev import encode, to_answers, to_record

    questions = dict(QUESTIONS)
    if "previousRequest" in state:
        questions["overridePreviousRequest"] = OVERRIDE_QUESTION
    record, metadata = to_record({"state": state, "questions": questions})
    encoded = encode(tok, record, max_state=max_context, max_branch=max_context, strict=True)
    answers = to_answers(kev.probs(encoded), metadata)
    _trim_kev_caches(kev)
    return {"answers": answers, "usage": {"stateTokens": encoded["state_tokens"]}}


def route_conversation(
    tok: Any,
    kev: Any,
    state: dict[str, Any],
    candidates: list[dict[str, Any]],
    max_context: int,
) -> dict[str, Any]:
    from tinykev import encode, to_answers, to_record

    criteria: dict[str, str] = {"new": NEW_CONVERSATION_CRITERION}
    for candidate in candidates:
        cid = candidate.get("id")
        desc = candidate.get("description")
        if not isinstance(cid, str) or not cid or cid == "new" or not isinstance(desc, str) or not desc:
            raise ValueError("each routing candidate must have a non-empty string id (not 'new') and description")
        criteria[cid] = desc

    questions = {
        "route": {
            "type": "choice",
            "instructions": (
                "Should this request continue or steer one of the existing conversations, or start "
                "a brand-new conversation?"
            ),
            "criteria": criteria,
        }
    }
    record, metadata = to_record({"state": state, "questions": questions})
    encoded = encode(tok, record, max_state=max_context, max_branch=max_context, strict=True)
    answers = to_answers(kev.probs(encoded), metadata)
    _trim_kev_caches(kev)
    return {"answer": answers["route"], "usage": {"stateTokens": encoded["state_tokens"]}}


def load(tinykev_path: Path, model: str, max_context: int, *, jit: bool = False) -> tuple[Any, Any]:
    root = tinykev_path.expanduser().resolve()
    if not (root / "tinykev" / "__init__.py").is_file():
        raise FileNotFoundError(f"{root} is not a tinykev checkout (tinykev/__init__.py is missing)")
    for entry in (root / "vendor" / "tinygrad", root):
        sys.path.insert(0, str(entry))
    os.environ["PYTHONPATH"] = os.pathsep.join(
        [str(root / "vendor" / "tinygrad"), str(root), os.environ.get("PYTHONPATH", "")]
    )
    from tinykev import load_kev

    # Interactive editing produces a new (R, L, N) shape whenever file length shifts; keeping
    # jit=False avoids unbounded per-shape Metal buffer graphs and OOM/hangs on 16 GB Macs.
    tok, kev, _ = load_kev(model, max_context=max_context, jit=jit)
    return tok, kev


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tinykev", type=Path, required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--max-context", type=int, required=True)
    parser.add_argument("--jit", action="store_true", help="Enable tinygrad TinyJit per shape")
    args = parser.parse_args(argv)

    try:
        tok, kev = load(args.tinykev, args.model, args.max_context, jit=args.jit)
    except Exception as error:
        emit({"type": "fatal", "message": str(error)})
        traceback.print_exc()
        return 1

    emit({"type": "ready", "model": args.model, "pid": os.getpid()})
    for line in sys.stdin:
        request_id: int | None = None
        try:
            request = json.loads(line)
            if not isinstance(request, dict) or not isinstance(request.get("id"), int):
                raise ValueError("request must be an object with an integer id")
            request_id = request["id"]
            state = request.get("state")
            if not isinstance(state, dict):
                raise ValueError("request.state must be an object")
            op = request.get("op", "decide")
            if op == "route":
                candidates = request.get("candidates")
                if not isinstance(candidates, list) or not candidates:
                    raise ValueError("route request requires a non-empty candidates list")
                result = route_conversation(tok, kev, state, candidates, args.max_context)
                emit({"type": "routeResult", "id": request_id, **result})
            elif op == "decide":
                result = decide(tok, kev, state, args.max_context)
                emit({"type": "result", "id": request_id, **result})
            else:
                raise ValueError(f"unsupported bridge op: {op}")
        except Exception as error:
            emit({"type": "error", "id": request_id, "message": str(error)})
            traceback.print_exc()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
