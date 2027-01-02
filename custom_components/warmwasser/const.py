"""Konstanten der Integration Warmwasser-Infokarten."""

from __future__ import annotations

DOMAIN = "warmwasser"
NAME = "Warmwasser-Infokarten"
GERAET = "Warmwasser"  # Gerätename = Vorsilbe der Entitätsnamen („Warmwasser Status“, „Warmwasser Duschen ab“ …)
VERSION = "1.15.1"

# Entitäten der Integration (feste IDs, damit Karte, Automationen und Verlauf sie wiederfinden)
STATUS = "sensor.warmwasser_status"
NACHHEIZEN = "binary_sensor.warmwasser_nachheizen"
SIGNAL_AKTUALISIERT = f"{DOMAIN}_aktualisiert"

# Einstellbare Werte (number-Entitäten): Schlüssel → (entity_id, Name, Standard, min, max, Schritt, Einheit, Symbol)
ZAHLEN: dict[str, tuple[str, str, float, float, float, float, str, str]] = {
    "duschen_ab": ("number.warmwasser_duschen_ab", "Duschen ab", 38.0, 30.0, 50.0, 0.5, "°C", "mdi:shower-head"),
    "baden_ab": ("number.warmwasser_baden_ab", "Baden ab", 42.0, 30.0, 50.0, 0.5, "°C", "mdi:bathtub"),
    "speicher_liter": (
        "number.warmwasser_speicher_liter",
        "Speicher Liter",
        300.0,
        100.0,
        1000.0,
        10.0,
        "L",
        "mdi:water-boiler",
    ),
    "liter_dusche": (
        "number.warmwasser_liter_pro_dusche",
        "Liter pro Dusche",
        60.0,
        20.0,
        150.0,
        5.0,
        "L",
        "mdi:shower-head",
    ),
    "liter_bad": (
        "number.warmwasser_liter_pro_bad",
        "Liter pro Bad",
        150.0,
        60.0,
        300.0,
        10.0,
        "L",
        "mdi:bathtub-outline",
    ),
}

# Bescheid geben: Wunsch je Person (select-Entität)
WUENSCHE = ["Aus", "Duschen", "Baden"]
AUS = "Aus"
BESCHEID_STUNDEN = 4  # unerfüllte Wünsche enden nach so vielen Stunden (leise Info an die Person)

# Optionen der Integration
OPT_TEMPERATUR = "temperatur"  # Speichertemperatur (Pflicht)
OPT_ZIEL = "ziel"  # aktuelles Ziel der Wärmepumpe (optional, sonst Komfort)
OPT_KOMFORT = "komfort"  # Sollwert Komfort (number/input_number) – nötig fürs Nachheizen
OPT_ECO = "eco"  # Sollwert Eco (optional)
OPT_HEIZT = "heizt"  # „Boiler heizt“ (binary_sensor, optional)
OPT_SPERRE = "sperre"  # Sperrzeit des Netzbetreibers (binary_sensor, optional)
OPT_RATE = "aufheizrate"  # Aufheizrate in °C/h (optional, sonst selbst gemessen)
OPT_PERSONEN = "personen"  # Liste [{person, name, notify}]
OPT_LINK = "link"  # Seite, die beim Antippen der Nachricht öffnet (optional)
OPT_HYSTERESE = "nachheizen_unter"  # die WP heizt nach, sobald der Speicher so viele K unter ihr Ziel fällt
OPT_KAPPE = "nachheizen_max"  # höchstes Ziel für „Nachheizen“ aus der Karte
OPT_MODELL_A = "modell_a"  # Aufheizrate ≈ a − b · T  [K/h]
OPT_MODELL_B = "modell_b"

STANDARD = {
    OPT_HYSTERESE: 5.0,
    OPT_KAPPE: 52.0,
    OPT_MODELL_A: 11.6,
    OPT_MODELL_B: 0.12,
}

# Prognose (aus dem Verlauf einer Luft-Wasser-Wärmepumpe ermittelt, siehe README)
PAUSE_S = 600  # „Boiler heizt“ geht beim Abtauen kurz aus – bis 10 min zählt als „heizt weiter“
KORREKTUR_AB_MIN = 15  # gemessene Rate erst zählen, wenn die WP so lange heizt
KORREKTUR_MIN = 0.6
KORREKTUR_MAX = 1.8
RATE_MIN = 0.5  # °C/h – darunter wird nicht korrigiert
START_MIN = 4  # die WP startet erst noch: so viele Minuten dazu
HYSTERESE_STATUS = 0.3  # K – der Fühler springt oft um 0,1 K
RATE_FENSTER_S = 900  # eigene Aufheizrate: Mittel über 15 min (wenn kein Sensor gewählt ist)
RATE_MINDESTENS_S = 300

# Szenarien „Reicht der Speicher für …“: Energiebilanz gegen Kaltwasser, nutzbar 80 % des Speichers
KALTWASSER = 10.0
DUSCHE_TEMP = 38.0
BAD_TEMP = 40.0
NUTZBAR = 0.8
SZENARIEN = [("3 Duschen", 3, 0), ("4 Duschen", 4, 0), ("2 Duschen + 1 Bad", 2, 1), ("3 Duschen + 1 Bad", 3, 1)]

# Nachheizen
ZIEL_MIN = 40.0
ZIEL_MAX = 60.0  # 60 °C z. B. für eine Legionellen-Aufheizung, die Karte nutzt höchstens OPT_KAPPE
START_UEBER = 5.5  # Sollwert so weit über den Speicher setzen, dass die WP sofort startet
SCHON_WARM = 0.3  # Speicher ≥ Ziel − 0,3 K → nichts zu tun
ERREICHT_UEBER = 0.4  # fertig, sobald der Speicher über Ziel + 0,4 K ist
KOMFORT_STANDARD = 45.0
ECO_STANDARD = 41.0
WARTEN_START_S = 20 * 60  # so lange auf den Start der WP warten …
WARTEN_START_SPERRE_S = 3 * 3600  # … während einer Sperrzeit länger
WARTEN_ENDE_S = 4 * 3600
AUS_HALTEN_S = 15 * 60  # WP so lange aus → sie hört von selbst auf
ABSICHERN_S = 5 * 3600  # spätestens dann die normalen Sollwerte zurück
WP_WERTE_WARTEN_S = 15 * 60  # nach einem Neustart so lange auf die Werte der WP warten
WIEDERHOLEN_S = 300  # Zurückstellen fehlgeschlagen → erneut versuchen

# Karten (werden auf allen Dashboards automatisch geladen)
STATIC_URL = "/warmwasser_dateien"
KARTEN = ("warmwasser-karte.js", "warmwasser-fortschritt.js", "wp-temperaturlog.js")

# Dienste
DIENST_NACHHEIZEN = "nachheizen"
DIENST_BEENDEN = "nachheizen_beenden"

# Speicher (.storage)
SPEICHER_VERSION = 1
