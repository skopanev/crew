"""Strict retry proofs from real processes and immutable Git fixtures."""
import copy
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

BIN = Path(__file__).resolve().parents[1] / "bin"
RETRY = """
const retry = await import(process.argv[1]);
const controller = new AbortController();
process.once('SIGTERM', () => controller.abort(new Error('interrupted')));
const receipt = JSON.parse(await Bun.stdin.text());
const before = JSON.stringify(receipt);
try {
  const value = await retry[process.argv[2]](process.argv[3], receipt, controller.signal);
  if (before !== JSON.stringify(receipt)) throw new Error('receipt mutated');
  console.log(JSON.stringify(value));
} catch (error) {
  if (error === controller.signal.reason && error.confirmed) console.log('null');
  else { console.error(error.message); process.exitCode = 1; }
}
"""
SETTINGS = {"path": "junit/report.xml", "format": "junit", "identity": "{file} > {name}"}
RUNNER = '''import os, pathlib, subprocess, sys, time
from xml.sax.saxutils import quoteattr
file = sys.argv[-1]
mode = os.environ.get("RETRY_MODE", "pass")
if mode == "sleep":
 pathlib.Path(os.environ["RETRY_COUNTER"]).write_text(str(os.getpid()))
 time.sleep(120)
counter = pathlib.Path(os.environ["RETRY_COUNTER"])
n = int(counter.read_text()) + 1 if counter.exists() else 1
counter.write_text(str(n))
if mode == "second_red" and n == 2: mode = "red"
if mode == "head": subprocess.run(["git", "commit", "--allow-empty", "-qm", "changed"], check=True)
out = pathlib.Path(os.environ["CREW_TEST_REPORT_DIR"]) / "junit/report.xml"
out.parent.mkdir(parents=True)
cases = '<testcase name="bad" file=' + quoteattr(file) + '>'
cases += '<failure message="persistent"/>' if mode == "red" else '<skipped/>' if mode == "skip" else ''
cases += '</testcase>'
if mode != "omit": cases += '<testcase name="good" file=' + quoteattr(file) + '/>'
if mode in ("old_skip", "new_skip"):
 cases += '<testcase name=' + quoteattr(mode) + ' file=' + quoteattr(file) + '><skipped/></testcase>'
if mode != "missing": out.write_text('<testsuite>' + cases + '</testsuite>')
print("sample", file, mode)
sys.exit(1 if mode == "red" else 0)
'''


class RetryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.previous = Path.cwd()
        os.chdir(self.repo)
        self.addCleanup(os.chdir, self.previous)
        self.environment = mock.patch.dict(os.environ, {
            "ticket_id": "task", "MEDULLA_RUN_DIR": str(self.root / "run"),
            "project_dir": str(self.repo), "module_name": ".", "test_report": json.dumps(SETTINGS),
            "NOT_REPRODUCED": json.dumps({"command": [sys.executable, "runner.py"], "attempts": 1}),
            "RETRY_COUNTER": str(self.root / "counter"), "RETRY_MODE": "pass",
            "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"})
        self.environment.start()
        self.addCleanup(self.environment.stop)
        for args in [("init", "-q"), ("config", "user.name", "Fixture"),
                     ("config", "user.email", "fixture@example.invalid")]:
            self.git(*args)
        (self.repo / "runner.py").write_text(RUNNER)
        (self.repo / "tests").mkdir()
        (self.repo / "tests/a.py").write_text("tracked\n")
        self.git("add", ".")
        self.git("commit", "-qm", "fixture")
        self.folder = self.root / "run/artifacts/gates/full"
        self.folder.mkdir(parents=True)
        self.path = self.folder / "receipt.json"
        os.environ["CREW_TEST_REPORT_DIR"] = str(self.folder / "test-report")
        started = time.time()
        log = self.folder / "1.log"
        with log.open("wb") as output:
            result = subprocess.run([sys.executable, "runner.py", "tests/a.py"],
                                    env={**os.environ, "RETRY_MODE": "red"}, stdout=output, stderr=subprocess.STDOUT)
        self.receipt = {"schema": 1, "task": "task", "run": str(self.root / "run"),
                        "repository": str(self.repo), "module": ".", "cwd": str(self.repo),
                        "base": self.git("rev-parse", "HEAD"), "tree": self.git("rev-parse", "HEAD^{tree}"),
                        "commands": ["initial full"], "timeout_seconds": 10, "passed": False, "unchanged": True,
                        "checks": [{"command": "initial full", "exit_code": result.returncode,
                                    "timed_out": False, "stdout_matches": True, "started_at": started,
                                    "log": str(log), "sha256": hashlib.sha256(log.read_bytes()).hexdigest()}],
                        "test_report": self.report(started)}
        (self.root / "counter").unlink()

    def git(self, *args):
        return subprocess.check_output(["git", *args], text=True, stderr=subprocess.PIPE).strip()

    def report(self, started=0):
        script = """
        const report = await import(process.argv[1]);
        console.log(JSON.stringify(report.collect(report.config(), process.env.CREW_TEST_REPORT_DIR,
                                                  Number(process.argv[2]))));
        """
        return json.loads(subprocess.check_output(["bun", "-e", script, BIN / "test-report.mjs", str(started)],
                                                  timeout=10))

    def retry(self, action, receipt):
        result = subprocess.run(["bun", "-e", RETRY, BIN / "test-retry.mjs", action, self.path],
                                input=json.dumps(receipt), text=True, capture_output=True, timeout=30)
        if result.returncode:
            raise ValueError(result.stderr)
        return json.loads(result.stdout)

    def proof(self):
        before = copy.deepcopy(self.receipt)
        proof = self.retry("run", self.receipt)
        self.assertEqual(self.receipt, before)
        self.assertIsNotNone(proof)
        final = {**self.receipt, "passed": True, "not_reproduced": proof}
        self.assertTrue(self.retry("verify", final))
        return final

    def test_real_subprocess_pass_preserves_initial_red_and_verifies(self):
        final = self.proof()
        self.assertEqual(final["not_reproduced"]["filenames"], ["tests/a.py"])
        self.assertEqual(json.loads((self.folder / "initial.json").read_text()), self.receipt)
        self.assertEqual(len(final["not_reproduced"]["reruns"]), 1)

    def test_two_samples_must_both_pass(self):
        os.environ["NOT_REPRODUCED"] = json.dumps({"command": [sys.executable, "runner.py"], "attempts": 2})
        self.assertEqual(len(self.proof()["not_reproduced"]["reruns"]), 2)

    def test_two_failed_files_need_two_complete_samples_each(self):
        (self.repo / "tests/b.py").write_text("tracked\n")
        self.git("add", "tests/b.py")
        self.git("commit", "-qm", "second file")
        self.receipt.update(base=self.git("rev-parse", "HEAD"), tree=self.git("rev-parse", "HEAD^{tree}"))
        entry = self.receipt["test_report"]
        file = self.folder / "test-report" / entry["path"]
        data = file.read_text()
        file.write_text(data.replace("</testsuite>", data.split("<testsuite>")[1]
                                    .replace('file="tests/a.py"', 'file="tests/b.py"')))
        entry.update(self.report())
        os.environ["NOT_REPRODUCED"] = json.dumps({"command": [sys.executable, "runner.py"], "attempts": 2})
        final = self.proof()
        self.assertEqual(final["not_reproduced"]["filenames"], ["tests/a.py", "tests/b.py"])
        self.assertEqual(len(final["not_reproduced"]["reruns"]), 4)
        final["not_reproduced"]["reruns"].pop()
        with self.assertRaises(ValueError):
            self.retry("verify", final)

    def test_persistent_or_second_red_never_becomes_green(self):
        for mode in ("red", "second_red"):
            with self.subTest(mode=mode):
                if (self.folder / "initial.json").exists():
                    (self.folder / "initial.json").unlink()
                (self.root / "counter").unlink(missing_ok=True)
                os.environ["RETRY_MODE"] = mode
                os.environ["NOT_REPRODUCED"] = json.dumps({"command": [sys.executable, "runner.py"], "attempts": 2})
                self.assertIsNone(self.retry("run", self.receipt))

    def test_missing_skipped_and_omitted_previously_passing_identity_refuse(self):
        for mode in ("missing", "skip", "omit"):
            with self.subTest(mode=mode):
                (self.folder / "initial.json").unlink(missing_ok=True)
                os.environ["RETRY_MODE"] = mode
                self.assertIsNone(self.retry("run", self.receipt))

    def test_original_skips_can_remain_while_every_executed_case_passes(self):
        entry = self.receipt["test_report"]
        file = self.folder / "test-report" / entry["path"]
        file.write_text(file.read_text().replace("</testsuite>",
            '<testcase name="old_skip" file="tests/a.py"><skipped/></testcase></testsuite>'))
        entry.update(self.report())
        os.environ["RETRY_MODE"] = "old_skip"
        self.proof()

    def test_new_skipped_identity_refuses_a_green_process(self):
        os.environ["RETRY_MODE"] = "new_skip"
        self.assertIsNone(self.retry("run", self.receipt))

    def test_mutated_log_is_refused(self):
        final = self.proof()
        Path(final["not_reproduced"]["reruns"][0]["log"]).write_text("changed")
        with self.assertRaises(ValueError):
            self.retry("verify", final)

    def test_mutated_head_is_refused_even_with_the_same_tree(self):
        final = self.proof()
        self.git("commit", "--allow-empty", "-qm", "new head")
        with self.assertRaises(ValueError):
            self.retry("verify", final)

    def test_runner_that_changes_head_cannot_produce_a_proof(self):
        os.environ["RETRY_MODE"] = "head"
        self.assertIsNone(self.retry("run", self.receipt))

    def test_changed_xml_or_embedded_results_are_refused(self):
        final = self.proof()
        final["not_reproduced"]["reruns"][0]["test_report"]["results"][0]["outcome"] = "skip"
        with self.assertRaises(ValueError):
            self.retry("verify", final)

    def test_malformed_report_objects_raise_value_error(self):
        final = self.proof()
        for invalid in ([], None, "report"):
            with self.subTest(invalid=invalid):
                changed = copy.deepcopy(final)
                changed["not_reproduced"]["reruns"][0]["test_report"] = invalid
                with self.assertRaises(ValueError):
                    self.retry("verify", changed)

    def test_missing_proof_is_false_and_changed_policy_refuses(self):
        self.assertFalse(self.retry("verify", self.receipt))
        final = self.proof()
        os.environ["NOT_REPRODUCED"] = json.dumps({"command": ["different"], "attempts": 1})
        with self.assertRaises(ValueError):
            self.retry("verify", final)

    def test_duplicate_sample_and_escaping_log_are_refused(self):
        os.environ["NOT_REPRODUCED"] = json.dumps({"command": [sys.executable, "runner.py"], "attempts": 2})
        final = self.proof()
        proof = final["not_reproduced"]
        proof["reruns"][1] = copy.deepcopy(proof["reruns"][0])
        proof["reruns"][1]["attempt"] = 2
        with self.assertRaises(ValueError):
            self.retry("verify", final)
        proof["reruns"][0]["log"] = str(self.root / "outside.log")
        with self.assertRaises(ValueError):
            self.retry("verify", final)

    def test_non_test_failure_refuses_before_any_sample(self):
        self.receipt["checks"][0]["exit_code"] = 2
        self.assertIsNone(self.retry("run", self.receipt))
        self.assertFalse((self.root / "counter").exists())

    def test_directory_is_not_a_tracked_file(self):
        entry = self.receipt["test_report"]
        file = self.folder / "test-report" / entry["path"]
        file.write_text(file.read_text().replace('file="tests/a.py"', 'file="tests"'))
        entry.update(self.report())
        self.assertIsNone(self.retry("run", self.receipt))

    def test_stop_reaps_the_active_subprocess_group(self):
        os.environ["RETRY_MODE"] = "sleep"
        pid_file = self.root / "counter"
        with subprocess.Popen(["bun", "-e", RETRY, BIN / "test-retry.mjs", "run", self.path],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              text=True) as worker:
            worker.stdin.write(json.dumps(self.receipt))
            worker.stdin.close()
            deadline = time.monotonic() + 5
            while not pid_file.exists() and time.monotonic() < deadline:
                time.sleep(0.01)
            worker.terminate()
            self.assertEqual(worker.wait(timeout=15), 0, worker.stderr.read())
            self.assertIsNone(json.loads(worker.stdout.read()))
            with self.assertRaises(ProcessLookupError):
                os.kill(int(pid_file.read_text()), 0)
