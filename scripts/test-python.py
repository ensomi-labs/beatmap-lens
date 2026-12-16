"""Run the colocated harness, Inspector service, pipeline, evaluation, and learning unit tests."""
from __future__ import annotations

import argparse
from concurrent.futures import ProcessPoolExecutor, as_completed
from fnmatch import fnmatch
import io
import os
from pathlib import Path
import sys
import time
import traceback
import unittest

REPO = Path(__file__).resolve().parents[1]
AREAS = [
    area
    for area in (
        REPO / 'harness',
        REPO / 'apps' / 'inspector' / 'server',
        REPO / 'apps' / 'inspector' / 'server' / 'tempo',
        *(REPO / 'annotation' / name for name in ('pipeline', 'evaluation', 'learning', 'release')),
    )
    if (area / 'tests').is_dir()
]
EXTRA_SYS_PATH = [
    str(REPO / 'annotation'),
    *(str(area) for area in AREAS),
    *(str(area / 'tests') for area in AREAS),
]
_HEAVY_TOKENS = (
    'subprocess',
    'learning_audio',
    'learning_corpus',
    'harness_audio',
)
# Modules with strict wall-clock sub-100ms / sub-120ms latency assertions run uncontended.
_ISOLATED_LATENCY_MODULES = frozenset({'test_tempo_daemon.py'})


def _configure_sys_path() -> None:
    missing = [entry for entry in EXTRA_SYS_PATH if entry not in sys.path]
    if missing:
        sys.path[:0] = missing


def _discover_test_files(tests_dir: Path) -> list[Path]:
    """Match unittest.TestLoader.discover package traversal for test_*.py files."""
    discovered: list[Path] = []

    def walk(directory: Path) -> None:
        for entry in sorted(directory.iterdir()):
            if entry.is_file() and fnmatch(entry.name, 'test_*.py'):
                discovered.append(entry)
            elif entry.is_dir() and (entry / '__init__.py').is_file():
                walk(entry)

    walk(tests_dir)
    return discovered


def _inspect_file(file_path: Path) -> tuple[bool, int]:
    try:
        content = file_path.read_text(encoding='utf-8', errors='ignore')
        is_heavy = any(token in content for token in _HEAVY_TOKENS)
        return (is_heavy, file_path.stat().st_size)
    except OSError:
        return (False, 0)


def _iter_cases(suite: unittest.TestSuite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from _iter_cases(item)
        else:
            yield item


def _has_suite_level_hooks(cases: list[unittest.TestCase]) -> bool:
    seen_modules: set[str] = set()
    seen_classes: set[type] = set()
    for case in cases:
        cls = type(case)
        if cls not in seen_classes:
            seen_classes.add(cls)
            if (
                cls.__dict__.get('setUpClass') is not None
                or cls.__dict__.get('tearDownClass') is not None
                or any(
                    base is not unittest.TestCase
                    and base is not object
                    and ('setUpClass' in base.__dict__ or 'tearDownClass' in base.__dict__)
                    for base in cls.__mro__
                )
            ):
                return True
        mod_name = cls.__module__
        if mod_name not in seen_modules:
            seen_modules.add(mod_name)
            mod = sys.modules.get(mod_name)
            if mod is not None and (
                hasattr(mod, 'setUpModule') or hasattr(mod, 'tearDownModule')
            ):
                return True
    return False


def _run_task(task: tuple[str, str, int, int]) -> dict:
    tests_dir, file_str, shard_index, shard_count = task
    _configure_sys_path()
    file_path = Path(file_str)
    label = str(file_path.relative_to(REPO))
    if shard_count > 1:
        label = f'{label} [{shard_index + 1}/{shard_count}]'
    started = time.perf_counter()
    try:
        discovered = unittest.TestLoader().discover(
            str(file_path.parent),
            pattern=file_path.name,
            top_level_dir=tests_dir,
        )
        if shard_count > 1:
            cases = list(_iter_cases(discovered))
            if _has_suite_level_hooks(cases):
                suite = discovered if shard_index == 0 else unittest.TestSuite()
            else:
                suite = unittest.TestSuite(
                    case for idx, case in enumerate(cases) if idx % shard_count == shard_index
                )
        else:
            suite = discovered

        progress = io.StringIO()
        result = unittest.TextTestRunner(stream=progress, verbosity=1, descriptions=True).run(suite)
        first_line = progress.getvalue().splitlines()[0] if progress.getvalue() else ''
        return {
            'file': label,
            'elapsed': time.perf_counter() - started,
            'dots': first_line,
            'tests_run': result.testsRun,
            'skipped': len(result.skipped),
            'expected_failures': len(result.expectedFailures),
            'unexpected_successes': [str(test) for test in result.unexpectedSuccesses],
            'failures': [(str(test), tb) for test, tb in result.failures],
            'errors': [(str(test), tb) for test, tb in result.errors],
        }
    except BaseException:
        return {
            'file': label,
            'elapsed': time.perf_counter() - started,
            'dots': 'E',
            'tests_run': 0,
            'skipped': 0,
            'expected_failures': 0,
            'unexpected_successes': [],
            'failures': [],
            'errors': [(label, traceback.format_exc())],
        }


def _record_summary(summary: dict, summaries: list[dict], verbose: bool) -> None:
    summaries.append(summary)
    if verbose:
        status = (
            'FAIL'
            if (summary['failures'] or summary['errors'] or summary['unexpected_successes'])
            else 'OK'
        )
        if summary['tests_run'] or status == 'FAIL':
            print(
                f"{status:4s} {summary['elapsed']:6.2f}s  ({summary['tests_run']:3d} tests)  {summary['file']}",
                file=sys.stderr,
                flush=True,
            )
    elif summary['dots']:
        sys.stderr.write(summary['dots'])
        sys.stderr.flush()


def _parse_args(argv: list[str]) -> argparse.Namespace:
    default_jobs = int(os.environ.get('PYTHON_TEST_JOBS', min(os.cpu_count() or 1, 8)))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        '-j',
        '--jobs',
        type=int,
        default=max(1, default_jobs),
        help='Number of worker processes (use 1 for sequential execution).',
    )
    parser.add_argument(
        '-v',
        '--verbose',
        action='store_true',
        help='Print per-task timing and test counts.',
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(sys.argv[1:] if argv is None else argv)
    _configure_sys_path()

    if args.jobs <= 1:
        suite = unittest.TestSuite(
            unittest.TestLoader().discover(str(area / 'tests'), pattern='test_*.py')
            for area in AREAS
        )
        verbosity = 2 if args.verbose else 1
        result = unittest.TextTestRunner(verbosity=verbosity).run(suite)
        return int(not result.wasSuccessful())

    parallel_entries: list[tuple[tuple[int, int], str, str, int]] = []
    isolated_tasks: list[tuple[str, str, int, int]] = []
    heavy_shards = min(4, args.jobs)

    for area in AREAS:
        tests_dir = area / 'tests'
        for file_path in _discover_test_files(tests_dir):
            if file_path.name in _ISOLATED_LATENCY_MODULES:
                isolated_tasks.append((str(tests_dir), str(file_path), 0, 1))
                continue
            is_heavy, size = _inspect_file(file_path)
            shards = heavy_shards if is_heavy else 1
            parallel_entries.append(((int(is_heavy), size), str(tests_dir), str(file_path), shards))

    parallel_entries.sort(key=lambda entry: entry[0], reverse=True)
    heavy_entries = [entry for entry in parallel_entries if entry[0][0]]
    light_entries = [entry for entry in parallel_entries if not entry[0][0]]
    parallel_tasks: list[tuple[str, str, int, int]] = [
        *(
            (tests_dir, file_str, shard_idx, shards)
            for shard_idx in range(max(1, heavy_shards))
            for _, tests_dir, file_str, shards in heavy_entries
            if shard_idx < shards
        ),
        *(
            (tests_dir, file_str, 0, 1)
            for _, tests_dir, file_str, _ in light_entries
        ),
    ]

    if not parallel_tasks and not isolated_tasks:
        print('Ran 0 tests in 0.000s\n\nOK', file=sys.stderr)
        return 0

    started = time.perf_counter()
    summaries: list[dict] = []

    if parallel_tasks:
        workers = min(args.jobs, len(parallel_tasks))
        with ProcessPoolExecutor(max_workers=workers, initializer=_configure_sys_path) as pool:
            future_map = {pool.submit(_run_task, task): task for task in parallel_tasks}
            for future in as_completed(future_map):
                task = future_map[future]
                try:
                    summary = future.result()
                except BaseException:
                    rel_file = str(Path(task[1]).relative_to(REPO))
                    summary = {
                        'file': rel_file,
                        'elapsed': 0.0,
                        'dots': 'E',
                        'tests_run': 0,
                        'skipped': 0,
                        'expected_failures': 0,
                        'unexpected_successes': [],
                        'failures': [],
                        'errors': [(rel_file, traceback.format_exc())],
                    }
                _record_summary(summary, summaries, args.verbose)

    for task in isolated_tasks:
        _record_summary(_run_task(task), summaries, args.verbose)

    if not args.verbose:
        sys.stderr.write('\n')

    elapsed = time.perf_counter() - started
    total_run = sum(item['tests_run'] for item in summaries)
    total_skipped = sum(item['skipped'] for item in summaries)
    total_expected_failures = sum(item['expected_failures'] for item in summaries)
    failures = [entry for item in summaries for entry in item['failures']]
    errors = [entry for item in summaries for entry in item['errors']]
    unexpected_successes = [entry for item in summaries for entry in item['unexpected_successes']]

    separator1 = '=' * 70
    separator2 = '-' * 70
    for kind, collection in (('ERROR', errors), ('FAIL', failures)):
        for test_desc, tb in collection:
            print(f'{separator1}\n{kind}: {test_desc}\n{separator2}\n{tb}', file=sys.stderr)
    for test_desc in unexpected_successes:
        print(f'{separator1}\nUNEXPECTED SUCCESS: {test_desc}\n{separator2}', file=sys.stderr)

    print(f'{separator2}\nRan {total_run} tests in {elapsed:.3f}s\n', file=sys.stderr)

    failed = bool(failures or errors or unexpected_successes)
    infos: list[str] = []
    if failed:
        if failures:
            infos.append(f'failures={len(failures)}')
        if errors:
            infos.append(f'errors={len(errors)}')
        if unexpected_successes:
            infos.append(f'unexpected successes={len(unexpected_successes)}')
        if total_skipped:
            infos.append(f'skipped={total_skipped}')
        print(f"FAILED ({', '.join(infos)})", file=sys.stderr)
        return 1

    if total_skipped:
        infos.append(f'skipped={total_skipped}')
    if total_expected_failures:
        infos.append(f'expected failures={total_expected_failures}')
    suffix = f" ({', '.join(infos)})" if infos else ''
    print(f'OK{suffix}', file=sys.stderr)
    return 0


if __name__ == '__main__':
    sys.exit(main())
