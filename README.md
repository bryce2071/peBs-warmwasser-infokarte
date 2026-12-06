# Warmwasser-Infokarte für Home Assistant

Reicht das Warmwasser im Speicher der Wärmepumpe **zum Duschen oder Baden – und wenn nicht, wann wieder?**
Die Integration rechnet das aus der Speichertemperatur aus, zeigt es auf einer eigenen Karte, kann die Wärmepumpe
**sofort nachheizen** lassen und schickt auf Wunsch eine **Nachricht aufs Handy**, sobald es reicht.

*English: Tells whether the hot water tank of a heat pump is warm enough for a shower or a bath and when it will
be, shows it on its own card (with “enough for 3/4 showers or 3 showers + 1 bath?”), can make the heat pump reheat
right away and notifies a person as soon as there is enough hot water. German user interface.*

## Was dazugehört

- **`sensor.warmwasser_status`** – `Baden` / `Duschen` / `Zu kalt` (mit 0,3 K Hysterese) und als Attribute die
  Prognose: wann es zum Duschen bzw. Baden reicht (Uhrzeit, Minuten, Grund), ob der Speicher für **3 Duschen,
  4 Duschen oder 3 Duschen + 1 Bad** reicht, wie lange „Nachheizen“ dauern würde, Modus der Wärmepumpe u. a.
- **Karte `custom:warmwasser-karte`** – große Speichertemperatur mit Ampel, Balken mit den Schwellen (antippen =
  ändern), „Duschen / Baden ab …“ mit Uhrzeit, „Reicht der Speicher für …“, Knopf **„Jetzt nachheizen“**, Verlauf
  der letzten Stunden mit Stunden-Tabelle und **„Bescheid geben“** an eine Person.
- **Zeile `custom:warmwasser-fortschritt`** – Fortschrittsbalken, solange nachgeheizt wird (Start → Ziel, Restzeit,
  „kommt kaum voran“, Abbrechen).
- **Nachheizen** (Dienst `warmwasser.nachheizen`): Die normalen Sollwerte Komfort/Eco werden gemerkt und kurz so
  weit angehoben, dass die Wärmepumpe sofort startet; ist das Ziel erreicht (oder hört die Wärmepumpe auf), kommen
  die gemerkten Werte zurück – auch nach einem Neustart oder Fehler (spätestens nach 5 Stunden).
- **Bescheid geben** – je Person ein Auswahlfeld (Aus / Duschen / Baden). Reicht es (schon), bekommt die Person eine
  Nachricht aufs Handy; ein unerfüllter Wunsch endet nach 4 Stunden mit einer leisen Info.
- Einstellungen als Entitäten: **Duschen ab** (38 °C), **Baden ab** (42 °C), **Speicher Liter** (300 l),
  **Liter pro Dusche** (60 l), **Liter pro Bad** (150 l).

Beide Karten lädt die Integration selbst – kein Eintrag unter „Ressourcen“ nötig.

## Voraussetzungen

- Home Assistant 2025.1 oder neuer.
- Ein Sensor mit der **Temperatur im Warmwasserspeicher** (Pflicht).
- Für „Nachheizen“: der **Warmwasser-Sollwert Komfort** der Wärmepumpe als `number` oder `input_number`
  (optional ein zweiter Sollwert Eco).
- Besser wird die Prognose mit: aktuellem Ziel der Wärmepumpe, einem Sensor „Wärmepumpe heizt Warmwasser“
  (`binary_sensor`), der Sperrzeit des Netzbetreibers und einem Sensor mit der Aufheizrate in °C/h (sonst misst die
  Integration den Anstieg der letzten 15 Minuten selbst).
- Für „Bescheid geben“: Personen und die Home-Assistant-App auf deren Handys (`notify.mobile_app_…`).

## Installation

1. **Einstellungen → Marketplace → ⋮ → Benutzerdefinierte Repositories** und
   `https://github.com/bryce2071/peBs-warmwasser-infokarte` als **Integration** hinzufügen.
2. „Warmwasser-Infokarte“ installieren und Home Assistant neu starten.
3. **Einstellungen → Geräte & Dienste → Integration hinzufügen → Warmwasser-Infokarte**:
   1. Wärmepumpe und Speicher: Speichertemperatur, optional aktuelles Ziel, Sollwerte Komfort/Eco, „heizt“,
      Sperrzeit, Aufheizrate.
   2. Bescheid geben: Personen (optional) und die Seite, die beim Antippen der Nachricht öffnet.
   3. Handys: je Person der Benachrichtigungsdienst (Vorschlag aus dem Tracker der Person).
4. Karte auf ein Dashboard legen – mehr braucht es nicht:

   ```yaml
   type: custom:warmwasser-karte
   ```

Unter **Konfigurieren** gibt es zusätzlich die „Feinheiten der Prognose“ (siehe unten).

## Karte `custom:warmwasser-karte`

| Option | Standard | Bedeutung |
| --- | --- | --- |
| `entity` | `sensor.warmwasser_status` | Status-Sensor der Integration |
| `titel` | Warmwasser | Überschrift |
| `min` / `max` | 20 / 50 | Skala des Balkens in °C |
| `stunden` | 12 | Verlauf (0 = aus) |
| `szenarien` | true | „Reicht der Speicher für …“ |
| `bad_szenario` | wochenende | „3 Duschen + 1 Bad“ zeigen: `wochenende`, `immer`, `nie` |
| `nachheizen` | true | Knöpfe zum Nachheizen |
| `bescheid` | true | „Bescheid geben“ |
| `personen` | aus der Integration | eigene Liste `[{name, entity, person}]` (entity = select/input_select mit Aus/Duschen/Baden) |
| `temperatur`, `duschen_ab`, `baden_ab` … | aus der Integration | andere Entitäten |
| `nachheizen_skript`, `nachheizen_beenden` | – | eigene Skripte statt der Dienste |

Der allgemeine Knopf „Jetzt nachheizen auf 45 °C“ erscheint nur, wenn er etwas bringt: Die Wärmepumpe ruht, der
Speicher liegt unter dem normalen Komfort-Ziel und Duschen/Baden oder ein gezeigtes Szenario wartet sonst noch.
In Zeilen, die nur mit Nachheizen reichen, steht ein kleiner Knopf mit der nötigen Temperatur. Jeder Knopf fragt
vorher nach.

## Zeile `custom:warmwasser-fortschritt`

In einer Entities-Karte, nur sichtbar während des Laufs:

```yaml
type: entities
entities:
  - type: conditional
    conditions:
      - condition: state
        entity: binary_sensor.warmwasser_nachheizen
        state: "on"
    row:
      type: custom:warmwasser-fortschritt
```

Optionen: `entity` (bzw. `skript`) – welcher Lauf, `ziel` (Zahl oder Entität), `titel`, `abbruch_stunden`,
`abbrechen` (Skript für „Abbrechen“, `false` = kein Knopf), `aussen` (Außentemperatur für den Hinweis „kommt kaum
voran“), `auto_abbruch: true`, wenn eine eigene Automation bei „kommt kaum voran“ abbricht. So folgt die Zeile z. B.
einer eigenen Legionellen-Aufheizung, die das Nachheizen mit `ziel: 60` nutzt.

Winter-Modus: `winter` (Entität, z. B. ein `input_boolean`, das während des Laufs an ist – oder `true`) und
`winter_titel` (Standard „Winter-Aufheizung“). Für Läufe, die bei Kälte nur so weit heizen, wie die Wärmepumpe
schafft: Die Zeile zeigt dann eine blaue Schneeflocke, statt Prozent und Restzeit den Anstieg seit dem Start und die
zuletzt gemessene Aufheizrate, und „kommt kaum voran“ ist ein ruhiger Hinweis („die WP ist am Limit“) statt einer
Warnung.

## Entitäten

| Entität | Inhalt |
| --- | --- |
| `sensor.warmwasser_status` | Baden / Duschen / Zu kalt mit Prognose und Szenarien als Attribute |
| `binary_sensor.warmwasser_nachheizen` | an, solange nachgeheizt wird; Attribute `ziel`, `seit`, `spaetestens`, gemerkte Sollwerte |
| `number.warmwasser_duschen_ab`, `number.warmwasser_baden_ab` | Schwellen (Baden zählt nie niedriger als Duschen) |
| `number.warmwasser_speicher_liter`, `number.warmwasser_liter_pro_dusche`, `number.warmwasser_liter_pro_bad` | Annahmen für die Szenarien |
| `select.warmwasser_info_<name>` | Wunsch je Person: Aus / Duschen / Baden |

Wichtige Attribute von `sensor.warmwasser_status`: `duschen_|baden_` + `minuten`, `um`, `grund`, `text`,
`nachheizen_minuten`; `temperatur`, `wp_ziel`, `wp_modus` (Komfort/Eco/Nachheizen), `wp_heizt`, `aufheizrate`,
`korrektur`, `szenarien` (Liste mit name, duschen, baeder, noetig, grund, minuten, um, text, nachheizen_minuten),
`nachheizen`, `nachheizen_ziel`, `nachheizen_minuten`, `nachheizen_max`.
Gründe: `bereit`, `heizt`, `startet`, `wartet` (bis die Wärmepumpe von selbst nachheizt), `komfort` (morgens),
`nachheizen` (nur mit Nachheizen), `zuviel` (mehr als die Wärmepumpe schafft), `gesperrt` (Sperrzeit).

## Dienste

```yaml
action: warmwasser.nachheizen
data:
  ziel: 50          # 40–60 °C, ohne Angabe das normale Komfort-Ziel
```

```yaml
action: warmwasser.nachheizen_beenden
data:
  abbrechen: true   # laufendes Nachheizen sofort stoppen, gemerkte Sollwerte zurück
```

Ein neuer Aufruf von `nachheizen` ersetzt einen laufenden (die gemerkten normalen Sollwerte bleiben). Ist der
Speicher schon warm genug, passiert nichts (Antwort `gestartet: false`).

## So wird gerechnet

- **Aufheizen:** Rate ≈ 11,6 − 0,12 · T K/h → Minuten von T bis X = 500 · ln((11,6 − 0,12·T) / (11,6 − 0,12·X)).
  Heizt die Wärmepumpe seit mindestens 15 Minuten, wird mit der gemessenen Rate korrigiert (0,6 … 1,8). Muss sie
  erst starten: +4 Minuten. Kurze Pausen beim Abtauen (bis 10 Minuten) zählen als „heizt weiter“.
- **Wann heizt die Wärmepumpe von selbst?** Sobald der Speicher 5 K unter ihr Ziel fällt. Liegt eine Schwelle über
  dem Eco-Ziel, aber unter Komfort, reicht es „erst morgens“ bzw. mit Nachheizen.
- **Szenarien:** Energiebilanz gegen 10 °C kaltes Wasser (Dusche = Liter × 28 K, Bad = Liter × 30 K), nutzbar sind
  80 % des Speichers → nötige Temperatur = 10 + Summe / (0,8 × Speicherliter), mindestens die Duschen- bzw.
  Baden-Schwelle. Nachheizen während des Duschens ist nicht eingerechnet (eher vorsichtig).
- **Feinheiten** (Konfigurieren → letzte Seite): Nachheiz-Grenze der Wärmepumpe (5 K), höchstes Ziel für die Knöpfe
  der Karte (52 °C) und die beiden Zahlen der Aufheizrate. Die Standardwerte stammen aus dem Verlauf einer
  Luft-Wasser-Wärmepumpe und passten dort auf etwa ±8 %.

## Daten

Einstellungen, ein laufendes Nachheizen mit den gemerkten Sollwerten und offene Wünsche liegen in
`.storage/warmwasser.<eintrag>` und bleiben bei Updates und Neustarts erhalten.

## Lizenz

MIT – siehe [LICENSE](LICENSE).

## Haftungsausschluss

Privates Hobbyprojekt – kostenlos und ohne Gewähr. Die Nutzung erfolgt auf eigene Gefahr; prüfe Ergebnisse und
Einstellungen selbst, bevor du dich darauf verlässt.

*Private hobby project, provided free of charge and without any warranty – use at your own risk.*
