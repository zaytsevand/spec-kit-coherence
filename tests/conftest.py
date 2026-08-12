"""Make `scripts/` importable so the enumerator can be tested as a module.

The script is also a CLI, and two tests exercise it that way (argument parsing and
exit codes are part of the contract with CI). The rest import it directly.
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
