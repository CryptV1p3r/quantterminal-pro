"""QuantTerminal Pro order management: server-side OCO/OTO brackets that survive disconnects.

* :mod:`.machine` is the pure bracket state machine (events in, venue commands out).
* :mod:`.store` persists every step in SQLite (WAL) before any command is sent.
* :mod:`.engine` runs brackets against venues, re-sends after failures and recovers on start.
* :mod:`.venues` holds the venue adapters, including the local paper-trading venue.
"""

__version__ = "0.1.0"
