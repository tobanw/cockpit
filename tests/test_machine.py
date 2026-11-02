from cockpit import machine

MEMINFO = """MemTotal:       32858112 kB
MemFree:         1204224 kB
MemAvailable:   19480576 kB
SwapTotal:      16777216 kB
SwapFree:        9831424 kB
"""
GB = 1024**3


def test_overloaded_processor_makes_the_lamp_red() -> None:
    reading = machine.measure("55.54 38.26 28.54 21/443 401010", MEMINFO, 8, 1500 * GB, 428 * GB)
    assert reading["cpu"] == "over"
    assert reading["memory"] == "under"
    assert reading["disk"] == "under"
    assert reading["level"] == "over"
    assert reading["load"] == 55.5
    assert reading["memory_total_gb"] == 31
    assert reading["memory_used_gb"] == 12.8
    assert reading["swap_used_gb"] == 6.6
    assert reading["disk_free_gb"] == 428


def test_the_lamp_shows_the_worst_reading() -> None:
    reading = machine.measure("4.0 4.0 4.0 1/400 1", MEMINFO, 8, 1000 * GB, 100 * GB)
    assert (reading["cpu"], reading["disk"], reading["level"]) == ("under", "near", "near")


def test_full_cores_turn_orange_and_double_turns_red() -> None:
    assert machine.level(0.99, 1.0, 2.0) == "under"
    assert machine.level(1.0, 1.0, 2.0) == "near"
    assert machine.level(2.0, 1.0, 2.0) == "over"


def test_the_devbox_reads() -> None:
    reading = machine.read()
    assert reading["level"] in ("under", "near", "over")
