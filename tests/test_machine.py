from cockpit import machine

MEMINFO = """MemTotal:       32858112 kB
MemFree:         1204224 kB
MemAvailable:   19480576 kB
SwapTotal:      16777216 kB
SwapFree:        9831424 kB
"""
GB = 1024**3


def test_an_overloaded_processor_turns_the_lamp_dark_yellow_at_most() -> None:
    reading = machine.measure("55.54 38.26 28.54 21/443 401010", MEMINFO, 8, 1500 * GB, 428 * GB)
    assert reading["cpu"] == "busy"
    assert reading["memory"] == "under"
    assert reading["disk"] == "under"
    assert reading["level"] == "busy"
    assert reading["load"] == 55.5
    assert reading["memory_total_gb"] == 31
    assert reading["memory_used_gb"] == 12.8
    assert reading["swap_used_gb"] == 6.6
    assert reading["disk_free_gb"] == 428


def test_the_lamp_shows_the_worst_reading() -> None:
    reading = machine.measure("40.0 4.0 4.0 1/400 1", MEMINFO, 8, 1000 * GB, 100 * GB)
    assert (reading["cpu"], reading["disk"], reading["level"]) == ("busy", "near", "near")


def test_the_processor_turns_dark_yellow_from_two_jobs_per_core() -> None:
    assert machine.measure("15.9 0 0 1/1 1", MEMINFO, 8, GB, GB)["cpu"] == "under"
    assert machine.measure("16.0 0 0 1/1 1", MEMINFO, 8, GB, GB)["cpu"] == "busy"


def test_memory_and_disk_turn_orange_then_red() -> None:
    assert machine.level(0.79, 0.8, 0.9) == "under"
    assert machine.level(0.8, 0.8, 0.9) == "near"
    assert machine.level(0.9, 0.8, 0.9) == "over"


def test_the_devbox_reads() -> None:
    reading = machine.read()
    assert reading["level"] in machine.LEVELS
