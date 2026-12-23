# Default configuration options for block observer.
#
# To override settings add `config.whatever = ...` into `local_config.py`; adding settings *here*
# will often cause git conflicts.

# Local Judecoin node's JudeMQ RPC address, set by the entry point at runtime.
node_rpc = None

# Default blocks per page for the index.
blocks_per_page=20
# Maximum blocks per page a user can request
max_blocks_per_page=100

# Include ring member details on transaction pages.
enable_mixins_details=True
