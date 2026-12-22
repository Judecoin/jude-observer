import os

if os.environ.get('MOCK_MODE', '0') != '0':
    raise RuntimeError('MOCK_MODE must be disabled for mainnet')

from observer import app as app, config
import oxenmq

rpc_address = os.environ.get('JUDE_RPC_ADDRESS')
if not rpc_address:
    raise RuntimeError('JUDE_RPC_ADDRESS must point to the local Judecoin node')
config.node_rpc = oxenmq.Address(rpc_address)
