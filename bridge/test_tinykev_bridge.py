from __future__ import annotations

import sys
import types
import unittest
from unittest.mock import patch

import tinykev_bridge


class FakeKev:
    def __init__(self, output):
        self.output = output
        self.encoded = None

    def probs(self, encoded):
        self.encoded = encoded
        return self.output


def fake_tinykev(seen, answers):
    fake = types.ModuleType("tinykev")

    def to_record(request):
        seen["request"] = request
        return {"state": "state", "questions": []}, [{"id": "action"}]

    def encode(tok, record, **kwargs):
        seen["encode"] = (tok, record, kwargs)
        return {"state_tokens": 42}

    def to_answers(probs, metadata):
        seen["answers"] = (probs, metadata)
        return answers

    fake.to_record = to_record
    fake.encode = encode
    fake.to_answers = to_answers
    return fake


class BridgeTest(unittest.TestCase):
    def run_decision(self, state):
        seen = {}
        answers = {
            "action": {
                "type": "choice",
                "choice": "autocomplete",
                "confidence": 0.5,
                "probabilities": {"none": 0.1, "autocomplete": 0.7, "chat": 0.2},
            },
            "autocomplete": {"type": "noul", "noul": 0.8},
            "backgroundQuestion": {"type": "noul", "noul": 0.15},
            "agentTask": {"type": "noul", "noul": 0.2},
            "chatMode": {
                "type": "choice",
                "choice": "ask",
                "confidence": 0.6,
                "probabilities": {"ask": 0.8, "agent": 0.2},
            },
            "replaceCurrentLine": {"type": "noul", "noul": 0.7},
        }
        kev = FakeKev([[0.1, 0.7, 0.2]])
        with patch.dict(sys.modules, {"tinykev": fake_tinykev(seen, answers)}):
            result = tinykev_bridge.decide("tokenizer", kev, state, 2048)
        return seen, kev, result

    def test_decide_includes_action_agent_task_and_chat_mode_questions(self):
        seen, kev, result = self.run_decision({"currentLine": "# implement"})

        self.assertEqual(result["usage"], {"stateTokens": 42})
        self.assertEqual(result["answers"]["action"]["choice"], "autocomplete")
        self.assertEqual(result["answers"]["chatMode"]["choice"], "ask")
        questions = seen["request"]["questions"]
        self.assertEqual(
            set(questions),
            {
                "action",
                "autocomplete",
                "backgroundQuestion",
                "agentTask",
                "chatMode",
                "replaceCurrentLine",
            },
        )
        self.assertEqual(set(questions["chatMode"]["criteria"]), {"ask", "agent"})
        self.assertNotIn("overridePreviousRequest", questions)
        self.assertEqual(seen["encode"][2], {"max_state": 2048, "max_branch": 2048, "strict": True})
        self.assertEqual(kev.encoded, {"state_tokens": 42})

    def test_previous_request_adds_the_semantic_override_choice_question(self):
        seen, _, _ = self.run_decision(
            {
                "currentLine": "and this one as well",
                "previousRequest": {
                    "kind": "agent",
                    "currentLine": "make this function shorter",
                },
            }
        )

        questions = seen["request"]["questions"]
        override = questions["overridePreviousRequest"]
        self.assertEqual(override["type"], "choice")
        self.assertEqual(set(override["criteria"]), {"reuse", "override"})
        self.assertIn("document section", override["criteria"]["override"])

    def test_route_conversation_builds_dynamic_choice_with_new_option(self):
        seen = {}
        route_answer = {
            "route": {
                "type": "choice",
                "choice": "c0",
                "confidence": 0.4,
                "probabilities": {"new": 0.3, "c0": 0.6, "c1": 0.1},
            }
        }
        kev = FakeKev([[0.3, 0.6, 0.1]])
        candidates = [
            {"id": "c0", "description": "Continue shortening helpers in utils.py"},
            {"id": "c1", "description": "Explain caching in notes.md"},
        ]
        with patch.dict(sys.modules, {"tinykev": fake_tinykev(seen, route_answer)}):
            result = tinykev_bridge.route_conversation(
                "tokenizer",
                kev,
                {"request": {"prompt": "and this one as well"}},
                candidates,
                2048,
            )

        self.assertEqual(result["answer"]["choice"], "c0")
        self.assertEqual(result["usage"], {"stateTokens": 42})
        criteria = seen["request"]["questions"]["route"]["criteria"]
        self.assertEqual(set(criteria), {"new", "c0", "c1"})
        self.assertEqual(criteria["c0"], "Continue shortening helpers in utils.py")

        with self.assertRaises(ValueError):
            with patch.dict(sys.modules, {"tinykev": fake_tinykev(seen, route_answer)}):
                tinykev_bridge.route_conversation(
                    "tokenizer",
                    kev,
                    {},
                    [{"id": "new", "description": "reserved"}],
                    2048,
                )

    def test_trim_kev_caches_caps_input_buffer_cache(self):
        kev = FakeKev([[0.1, 0.7, 0.2]])
        kev._in_bufs = {i: [] for i in range(tinykev_bridge.MAX_CACHED_INPUT_SHAPES + 1)}
        tinykev_bridge._trim_kev_caches(kev)
        self.assertEqual(len(kev._in_bufs), 0)


if __name__ == "__main__":
    unittest.main()
