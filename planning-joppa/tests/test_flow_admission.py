"""Configured modules filter every flow input before the native claim."""
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from test_flow_batch import AtomicTracker, flow_stages, read
from test_configured_flow import Tracker
from provider_fixture import item


class FlowAdmissionTests(unittest.TestCase):
    def test_live_decider_excluded_child_skips_before_claim_and_context(self):
        # Run 134048cc selected this AC at revision124 while task2s9xo685 remained ready for implementation.
        address = 'ac:334dec35-7b8b-4e9c-826d-90b4a32c40b9'
        with tempfile.TemporaryDirectory() as folder:
            root, api = Path(folder), Tracker()
            selected = item(address, data={'stage':'to_decide','tags':['wallet']})
            selected['current_revision'] = 124
            api.nodes = {address:selected, 'task:2s9xo685':item('task:2s9xo685', address, {'stage':'to_implement'})}
            config = {'workspace':'example','url':api.url,'runs_folder':str(root),'urgent_tag':'urgent',
                      'selection':{'kind':'ac','data':{'stage':'to_decide'}},
                      'exclude_children':{'kind':'task','data':{'stage':'to_implement'}},
                      'context':{'roles':{'decider':{}}}}
            with patch.dict(os.environ, {'MEDULLA_RUN_DIR':str(root/'run'),'PLANNING_JOPPA_ITEM':address}), \
                    patch.object(flow_stages,'settings',return_value=config), \
                    patch.object(flow_stages,'client',return_value=api), \
                    patch.object(flow_stages,'load_contract',side_effect=AssertionError('Context must not start')), \
                    patch.object(flow_stages,'signal') as signal:
                flow_stages.prepare()
            signal.assert_called_once_with('SKIPPED','selected object has excluded children')
            result = read(root/'run/artifacts/result.json')
            self.assertEqual((result['status'],result['reason_code'],result['selected_revision']),('skipped','ADMISSION_SKIP',124))
            self.assertEqual(read(root/'run/artifacts/input.json')['selected']['address'],address)
            self.assertFalse((root/'run/artifacts/claim.json').exists())
            self.assertEqual(api.batches,[])
            self.assertNotIn('assignee',selected['document']['data'])

    def test_rejected_batch_members_are_not_claimed(self):
        with tempfile.TemporaryDirectory() as folder:
            root, api = Path(folder), AtomicTracker()
            module = root / 'admission.mjs'
            module.write_text('export const admission=row=>{console.error("ADMISSION_SKIP "+JSON.stringify({address:row.address}));return row.address!=="work:t2";};')
            config = {'workspace': 'example', 'url': api.url, 'runs_folder': str(root),
                      'selection': {'kind': 'work'}, 'batch': {'size': 3, 'by': 'data.repository'},
                      'admission_module': str(module), 'publication': {'file': 'operations.json'}}
            diagnostics = StringIO()
            with redirect_stderr(diagnostics), \
                    patch.dict(os.environ, {'MEDULLA_RUN_DIR': str(root / 'run'), 'PLANNING_JOPPA_ITEM': 'work:t1'}), \
                    patch.object(flow_stages, 'settings', return_value=config), \
                    patch.object(flow_stages, 'client', return_value=api), patch.object(flow_stages, 'emit'):
                flow_stages.prepare()
            self.assertIn('ADMISSION_SKIP {"address":"work:t2"}', diagnostics.getvalue())
            assignment = read(root / 'run/artifacts/input.json')
            self.assertEqual([row['address'] for row in assignment['items']], ['work:t1', 'work:t3'])
            self.assertIsNone(api.nodes['work:t2']['document']['data'].get('assignee'))
            self.assertEqual(len(api.batches), 1)

    def test_rejected_anchor_or_module_failure_stops_before_any_claim(self):
        for batch in (None, {'size': 3}):
            for body in ('export const admission=()=>false;', 'export const admission=()=>"yes";'):
                with self.subTest(batch=batch, body=body), tempfile.TemporaryDirectory() as folder:
                    root, api = Path(folder), AtomicTracker()
                    module = root / 'admission.mjs'; module.write_text(body)
                    config = {'workspace': 'example', 'url': api.url, 'runs_folder': str(root),
                              'selection': {'kind': 'work'}, 'admission_module': str(module)}
                    if batch:
                        config['batch'] = batch
                    with patch.dict(os.environ, {'MEDULLA_RUN_DIR': str(root / 'run'), 'PLANNING_JOPPA_ITEM': 'work:t1'}), \
                            patch.object(flow_stages, 'settings', return_value=config), \
                            patch.object(flow_stages, 'client', return_value=api):
                        if 'false' in body:
                            with redirect_stdout(StringIO()):
                                flow_stages.prepare()
                            self.assertEqual(read(root / 'run/artifacts/result.json')['status'], 'skipped')
                            self.assertFalse((root / 'run/artifacts/claim.json').exists())
                        else:
                            with self.assertRaises(ValueError):
                                flow_stages.prepare()
                    self.assertEqual(api.batches, [])
