# config.py - Constants and configuration
import os

MODEL = "claude-sonnet-4-20250514"
MAX_RETRIES = 2
HIGH_VALUE_THRESHOLD = float(os.getenv("HIGH_VALUE_THRESHOLD", "50000"))

# --- ANSI console colors ---
CYAN = "\033[96m"
GREEN = "\033[92m"
YELLOW = "\033[93m"
RED = "\033[91m"
DIM = "\033[2m"
BOLD = "\033[1m"
RESET = "\033[0m"
