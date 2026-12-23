import os
import subprocess
import sys
import unittest
from unittest.mock import patch

os.environ['MOCK_MODE'] = '1'

import mock_data
from observer import app, format_jude


class PosPresentationTests(unittest.TestCase):
    def setUp(self):
        app.testing = True
        self.client = app.test_client()

    def test_real_chain_mode_is_default(self):
        env = os.environ.copy()
        env.pop('MOCK_MODE', None)
        code = "import sys, types; sys.modules['oxenmq'] = types.ModuleType('oxenmq'); import lmq; print(lmq.MOCK_MODE)"
        result = subprocess.run([sys.executable, '-c', code], env=env, capture_output=True, text=True, check=True)
        self.assertEqual(result.stdout.strip(), 'False')

    def test_mainnet_rejects_mock_mode_before_loading_dependencies(self):
        result = subprocess.run(
            [sys.executable, '-S', '-c', 'import mainnet'],
            env=dict(os.environ, MOCK_MODE='1'), capture_output=True, text=True,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('RuntimeError: MOCK_MODE must be disabled for mainnet', result.stderr)

    def test_large_chain_amount_retains_atomic_precision(self):
        self.assertEqual(format_jude(18_446_744_000_000_001, tag=False),
                         '18446744.000000001')

    def test_pos_overview_and_statistics_do_not_call_difficulty_hashrate(self):
        with patch.dict(mock_data.MOCK_RESPONSES, {'rpc.hard_fork_info': lambda: {'version': 17, 'revision': 0}}):
            for path in ('/', '/statistics'):
                with self.subTest(path=path):
                    response = self.client.get(path)
                    self.assertEqual(response.status_code, 200)
                    html = response.get_data(as_text=True)
                    self.assertNotIn('Hash Rate', html)
                    self.assertNotIn('Difficulty', html)
                    self.assertIn('Staking', html)

    def test_historical_pow_metrics_still_visible(self):
        with patch.dict(mock_data.MOCK_RESPONSES, {'rpc.hard_fork_info': lambda: {'version': 15, 'revision': 0}}):
            self.assertIn('Hash Rate', self.client.get('/').get_data(as_text=True))

    def test_node_tables_show_versions_reported_by_rpc(self):
        def nodes():
            states = mock_data.get_service_nodes()['service_node_states']
            states[0]['service_node_version'] = [4, 0, 0]
            return {'service_node_states': states}

        with patch.dict(mock_data.MOCK_RESPONSES, {'rpc.get_service_nodes': nodes}):
            html = self.client.get('/service_nodes').get_data(as_text=True)
            self.assertIn('VERSION', html)
            self.assertIn('4.0.0', html)
            self.assertIn('3.2.0', html)

    def test_unverified_legacy_price_is_not_served_as_jude(self):
        for path in ('/api/prices', '/api/price/usd'):
            with self.subTest(path=path):
                response = self.client.get(path)
                self.assertEqual(response.status_code, 503)
                self.assertIn('unavailable', response.json['error'].lower())

    def test_unverified_staking_numbers_are_not_reported(self):
        stats = self.client.get('/statistics')
        self.assertEqual(stats.status_code, 200)
        self.assertNotIn('% of supply', stats.get_data(as_text=True))

        node_stats = self.client.get('/api/service_node_stats')
        self.assertEqual(node_stats.status_code, 200)
        self.assertNotIn('sn_reward', node_stats.json['data'])
        self.assertNotIn('sn_reward_interval', node_stats.json['data'])
        self.assertNotIn('sn_staking_requirement_min', node_stats.json['data'])

    def test_total_staked_includes_partial_contributions(self):
        states = mock_data.get_service_nodes()['service_node_states']
        self.assertTrue(any(not sn['funded'] and sn['total_contributed'] > 0 for sn in states))
        with patch.dict(mock_data.MOCK_RESPONSES,
                        {'rpc.get_service_nodes': lambda: {'service_node_states': states}}):
            with patch('observer.flask.render_template', return_value='ok') as render:
                self.assertEqual(self.client.get('/statistics').status_code, 200)
        self.assertEqual(render.call_args.kwargs['total_staked'],
                         sum(sn['total_contributed'] for sn in states))

    def test_pos_reward_uses_block_reward_name(self):
        with app.test_request_context('/block/1'):
            from flask import render_template
            header = {'height': 1, 'hash': 'a' * 64, 'major_version': 17, 'minor_version': 17,
                      'timestamp': 1792733088, 'block_size': 154, 'block_weight': 154,
                  'reward': 8960000000, 'nonce': 42}
            tx = {'tx_hash': 'b' * 64, 'vout': [{'amount': 8960000000}], 'size': 154, 'version': 3,
                  'extra': {}}
            html = render_template('block.html', info={'height': 2}, block_header=header,
                                   block={'info': {'pulse': {'round': 0}}}, miner_tx=tx,
                                   transactions=[], details_html=None)
            self.assertIn('Block Reward Transaction', html)
            self.assertNotIn('Miner Reward Transaction', html)
            self.assertIn('Pulse', html)
            self.assertNotIn('⛏ Mined', html)
            self.assertNotIn('Hash Rate', html)
            self.assertNotIn('Difficulty', html)


if __name__ == '__main__':
    unittest.main()
