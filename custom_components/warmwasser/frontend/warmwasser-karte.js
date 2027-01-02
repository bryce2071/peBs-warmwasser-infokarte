/*
 * Warmwasser-Karte – Speicher der Wärmepumpe
 * Version 1.4.0 · 05.12.2026
 *
 * Zeigt live die Speichertemperatur mit Ampel (reicht zum Baden / Duschen / zu kalt),
 * wann es voraussichtlich wieder reicht, ob es für 3 / 4 Duschen (am Wochenende auch
 * 3 Duschen + 1 Bad) reicht, „Jetzt nachheizen“, den Verlauf der letzten Stunden und
 * „Bescheid geben“ an eine auswählbare Person.
 *
 * Gehört zur Integration „Warmwasser-Infokarten“, die die Karte selbst lädt. Daten, Prognose und
 * Szenarien kommen aus sensor.warmwasser_status; welche Entitäten gemeint sind (Schwellen,
 * Annahmen, Speichertemperatur, Personen), steht in dessen Attributen entitaeten / quellen /
 * personen. Darum reicht:
 *
 * type: custom:warmwasser-karte
 *
 * Optionen (alle optional):
 * entity: sensor.warmwasser_status
 * temperatur: sensor.…                                 (sonst die Speichertemperatur der Integration)
 * duschen_ab / baden_ab: number.…                      (sonst die Schwellen der Integration)
 * titel: Warmwasser
 * min: 20 / max: 50                                    (Skala in °C)
 * stunden: 12                                          (Verlauf, 0 = aus)
 * szenarien: true                                      („Reicht für …“, false = aus)
 * bad_szenario: wochenende                             (3 Duschen + 1 Bad: wochenende / immer; nie = alle Zeilen mit Bad aus)
 * nachheizen: true                                     (Knopf „Jetzt nachheizen“, false = aus)
 * bescheid: true                                       („Bescheid geben“, false = aus)
 * personen:                                            (sonst die Personen der Integration)
 *   - name: Alex
 *     entity: select.warmwasser_info_alex
 *     person: person.alex                              (optional, für das Bild)
 *
 * Nachheizen: Dienste warmwasser.nachheizen (ziel) und warmwasser.nachheizen_beenden (abbrechen).
 * Mit nachheizen_skript / nachheizen_beenden (script.…) lassen sich stattdessen Skripte aufrufen.
 *
 * Quelle: https://github.com/bryce2071/peBs-ha-warmwasser-infokarten (MIT-Lizenz)
 */

const VERSION = '1.15.1';
const HERKUNFT = 'peBs Warmwasser-Infokarten';
const ABLAUF_STUNDEN = 4; // wie in der Integration (Attribut bescheid_stunden)

// Statusfarben (fest, immer mit Symbol + Text): gut / Warnung / kritisch
const STATUS = {
  Baden: { farbe: '#0ca30c', icon: 'mdi:bathtub', text: 'Reicht zum Baden' },
  Duschen: { farbe: '#fab219', icon: 'mdi:shower-head', text: 'Reicht zum Duschen' },
  'Zu kalt': { farbe: '#d03b3b', icon: 'mdi:snowflake-thermometer', text: 'Zu kalt zum Duschen' },
};
const ARTEN = {
  Duschen: { icon: 'mdi:shower-head', farbe: '#fab219', schluessel: 'duschen' },
  Baden: { icon: 'mdi:bathtub', farbe: '#0ca30c', schluessel: 'baden' },
};
const KURZ_GRUND = {
  wartet: 'wenn die WP nachheizt',
  komfort: 'morgens (Komfort)',
  unerreichbar: 'nicht erreichbar',
  nachheizen: 'nur mit Nachheizen',
  zuviel: 'zu viel für den Speicher',
  gesperrt: 'nach der EVU-Sperre',
};
const FRAGE_SEKUNDEN = 10; // so lange bleibt „Nachheizen starten?“ offen

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const num = (x) => {
  const n = parseFloat(x);
  return Number.isFinite(n) ? n : null;
};
const zahl = (x, d = 1) => (x == null || !Number.isFinite(x) ? '–' : x.toFixed(d).replace('.', ','));
const kurz = (x) => (x == null || !Number.isFinite(x) ? '–' : String(Math.round(x * 10) / 10).replace('.', ','));
const uhr = (ms) => new Date(ms).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
const dauer = (min) => (min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`);
const inMin = (min) => (min <= 0 ? 'gleich' : `in ${dauer(min)}`);
// wie in der Integration: auf 0,5 °C aufrunden, höchstens nachheizen_max (52 °C)
const zielRund = (x, max = 52) => Math.min(max, Math.max(40, Math.ceil(x * 2 - 1e-9) / 2));
const rgba = (hex, a) => {
  const h = String(hex).replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
};

const STIL = `
:host { display: block; }
ha-card { height: 100%; overflow: hidden; }
.karte { padding: 14px 16px 16px; display: flex; flex-direction: column; gap: 14px; color: var(--primary-text-color); }
.haupt { display: flex; flex-direction: column; gap: 12px; }
.meter { margin-top: 2px; }
.kopf { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.titel { font-size: 16px; font-weight: 500; }
.wp { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--secondary-text-color); white-space: nowrap; }
.wp .punkt { width: 8px; height: 8px; border-radius: 50%; background: var(--disabled-text-color, #898781); flex: none; }
.wp.an .punkt { background: #ec835a; animation: puls 1.6s ease-in-out infinite; }
@keyframes puls { 0%, 100% { box-shadow: 0 0 0 0 rgba(236, 131, 90, 0.55); } 50% { box-shadow: 0 0 0 5px rgba(236, 131, 90, 0); } }
@media (prefers-reduced-motion: reduce) { .wp.an .punkt { animation: none; } .fuell { transition: none; } }
.held { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 14px; cursor: pointer; width: fit-content; border-radius: 8px; }
.zahl { font-size: 48px; font-weight: 600; line-height: 1; letter-spacing: -0.02em; white-space: nowrap; }
.zahl .einheit { font-size: 22px; font-weight: 500; color: var(--secondary-text-color); margin-left: 3px; letter-spacing: 0; }
.pille { display: inline-flex; align-items: center; gap: 6px; padding: 5px 12px 5px 8px; border-radius: 999px; font-size: 14px; font-weight: 500; }
.pille ha-icon { --mdc-icon-size: 18px; }
.spur { position: relative; height: 10px; border-radius: 5px; }
.fuell { position: absolute; left: 0; top: 0; bottom: 0; border-radius: 5px; transition: width 0.6s ease; }
.marke { position: absolute; top: -3px; bottom: -3px; width: 2px; margin-left: -1px; border-radius: 1px; background: var(--primary-text-color); opacity: 0.55; }
.skala { position: relative; height: 22px; margin-top: 4px; font-size: 12px; color: var(--secondary-text-color); }
.skala .s { position: absolute; top: 0; transform: translateX(-50%); display: inline-flex; align-items: center; gap: 2px; white-space: nowrap; cursor: pointer; padding: 1px 3px; border-radius: 4px; }
.skala .s.links { transform: translateX(calc(-100% + 2px)); }
.skala .s.rechts { transform: translateX(-2px); }
.skala .s ha-icon { --mdc-icon-size: 14px; }
.skala .s:hover { color: var(--primary-text-color); }
.skala .ende { position: absolute; top: 2px; color: var(--disabled-text-color, #898781); }
.skala .ende.r { right: 0; }
.eta { display: flex; flex-direction: column; gap: 8px; }
.ww-einschaetzung { display: flex; flex-direction: column; gap: 12px; }
.zeile { display: grid; grid-template-columns: 24px auto 1fr; align-items: center; gap: 10px; font-size: 14px; }
.zeile ha-icon.art { --mdc-icon-size: 22px; color: var(--secondary-text-color); }
.was { display: flex; flex-direction: column; line-height: 1.25; }
.ab { font-size: 12px; color: var(--secondary-text-color); cursor: pointer; width: fit-content; border-radius: 4px; }
.ab:hover { text-decoration: underline; }
.wann { justify-self: end; text-align: right; display: flex; flex-direction: column; align-items: flex-end; line-height: 1.25; }
.wann span { font-size: 12px; color: var(--secondary-text-color); }
.wann.ja { flex-direction: row; align-items: center; gap: 4px; }
.wann.ja ha-icon { color: #0ca30c; --mdc-icon-size: 18px; }
.wann.info { font-size: 12px; color: var(--secondary-text-color); }
.verlauf { position: relative; touch-action: pan-y; min-height: 24px; }
.verlauf svg { display: block; overflow: visible; }
.raster { stroke: var(--divider-color, #e1e0d9); stroke-width: 1; }
.basis { stroke: var(--divider-color, #c3c2b7); stroke-width: 1; }
.achse, .schwelle-text { font-size: 10px; fill: var(--secondary-text-color); }
.fadenkreuz { stroke: var(--secondary-text-color); stroke-width: 1; opacity: 0.6; }
.tip { position: absolute; top: -8px; pointer-events: none; background: var(--card-background-color, var(--ha-card-background, #fff)); border: 1px solid var(--divider-color); border-radius: 6px; padding: 3px 8px; font-size: 12px; box-shadow: 0 2px 6px rgba(0, 0, 0, 0.15); display: flex; gap: 6px; align-items: baseline; white-space: nowrap; }
.tip[hidden] { display: none; }
.tip b { font-size: 13px; color: var(--primary-text-color); }
.tip span { color: var(--secondary-text-color); }
.leer { font-size: 12px; color: var(--secondary-text-color); padding: 6px 0; }
details.werte { font-size: 12px; color: var(--secondary-text-color); margin-top: -8px; }
details.werte summary { cursor: pointer; width: fit-content; }
table { width: 100%; border-collapse: collapse; margin-top: 6px; font-variant-numeric: tabular-nums; }
th, td { text-align: right; padding: 3px 6px; border-bottom: 1px solid var(--divider-color); }
th:first-child, td:first-child { text-align: left; }
th { font-weight: 500; }
.bescheid { border-top: 1px solid var(--divider-color); padding-top: 12px; display: flex; flex-direction: column; gap: 10px; }
.bescheid:empty { display: none; }
.ueber { display: flex; align-items: center; gap: 6px; font-size: 13px; color: var(--secondary-text-color); }
.ueber ha-icon { --mdc-icon-size: 18px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; }
.chip { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px 3px 3px; border-radius: 999px; border: 1px solid var(--divider-color); background: none; color: var(--primary-text-color); font: inherit; font-size: 13px; cursor: pointer; min-height: 34px; }
.chip img, .chip .initial { width: 26px; height: 26px; border-radius: 50%; object-fit: cover; flex: none; }
.chip .initial { display: inline-grid; place-items: center; background: var(--secondary-background-color, #e5e5e5); font-weight: 600; }
.chip.an { border-color: var(--primary-color); background: rgba(var(--rgb-primary-color, 3, 169, 244), 0.12); font-weight: 600; }
.chip .glocke { --mdc-icon-size: 16px; color: var(--primary-color); }
.reihe { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.segment { display: inline-flex; border: 1px solid var(--divider-color); border-radius: 999px; overflow: hidden; }
.segment button { display: inline-flex; align-items: center; gap: 4px; border: none; background: none; color: var(--primary-text-color); font: inherit; font-size: 13px; padding: 6px 12px; cursor: pointer; min-height: 34px; }
.segment button + button { border-left: 1px solid var(--divider-color); }
.segment button.an { background: rgba(var(--rgb-primary-color, 3, 169, 244), 0.14); font-weight: 600; }
.segment ha-icon { --mdc-icon-size: 18px; }
.los { margin-left: auto; border: 1px solid var(--primary-color); border-radius: 999px; padding: 7px 16px; min-height: 36px; background: var(--primary-color); color: var(--text-primary-color, #fff); font: inherit; font-size: 14px; font-weight: 500; cursor: pointer; }
.los.zweit { background: none; color: var(--primary-color); }
.liste { display: flex; flex-direction: column; gap: 4px; }
.liste:empty { display: none; }
.offen { display: flex; align-items: center; gap: 8px; font-size: 13px; padding: 3px 3px 3px 8px; border-radius: 8px; background: var(--secondary-background-color, rgba(0, 0, 0, 0.04)); }
.offen ha-icon { --mdc-icon-size: 18px; color: var(--secondary-text-color); flex: none; }
.offen span { flex: 1; }
.offen small { color: var(--secondary-text-color); margin-left: 4px; white-space: nowrap; }
.weg { border: none; background: none; color: var(--secondary-text-color); cursor: pointer; padding: 6px; border-radius: 50%; display: inline-grid; place-items: center; }
.weg ha-icon { --mdc-icon-size: 18px; }
.hinweis { font-size: 14px; color: var(--secondary-text-color); }
.szenarien { display: flex; flex-direction: column; gap: 8px; border-top: 1px solid var(--divider-color); padding-top: 12px; }
.szenarien .ueber .tag { margin-left: auto; font-size: 11px; line-height: 18px; padding: 0 8px; border-radius: 999px; background: var(--secondary-background-color, rgba(0, 0, 0, 0.06)); }
.was .klein { font-size: 12px; color: var(--secondary-text-color); }
.annahme { font-size: 12px; color: var(--secondary-text-color); line-height: 1.5; }
.annahme [role="button"] { cursor: pointer; border-radius: 4px; text-decoration: underline dotted; text-underline-offset: 3px; }
.annahme [role="button"]:hover { color: var(--primary-text-color); }
.mini { display: inline-flex; align-items: center; gap: 4px; border: 1px solid var(--primary-color); color: var(--primary-color); background: none; border-radius: 999px; padding: 4px 11px 4px 7px; font: inherit; font-size: 13px; min-height: 32px; cursor: pointer; white-space: nowrap; }
.mini ha-icon { --mdc-icon-size: 16px; }
.mini small { color: var(--secondary-text-color); font-size: 12px; }
.nachheizen { display: flex; align-items: center; gap: 10px; width: 100%; box-sizing: border-box; border: 1px solid var(--divider-color); border-radius: 12px; background: none; color: var(--primary-text-color); font: inherit; font-size: 14px; padding: 9px 12px; cursor: pointer; text-align: left; min-height: 44px; }
.nachheizen:hover { border-color: var(--primary-color); }
.nachheizen ha-icon { --mdc-icon-size: 20px; color: #ec835a; flex: none; }
.nachheizen small { margin-left: auto; color: var(--secondary-text-color); font-size: 12px; white-space: nowrap; }
.frage, .laeuft { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 10px; padding: 10px 12px; border-radius: 12px; background: var(--secondary-background-color, rgba(0, 0, 0, 0.04)); font-size: 14px; }
.frage > ha-icon { --mdc-icon-size: 20px; color: #ec835a; flex: none; }
.frage > span, .laeuft > span { flex: 1 1 170px; display: flex; flex-direction: column; line-height: 1.3; }
.frage small, .laeuft small { font-size: 12px; color: var(--secondary-text-color); }
.frage .knoepfe { display: flex; gap: 8px; margin-left: auto; }
.frage .los, .laeuft .los { margin-left: 0; }
.laeuft .los { margin-left: auto; }
.laeuft .punkt { width: 10px; height: 10px; border-radius: 50%; background: #ec835a; flex: none; animation: puls 1.6s ease-in-out infinite; }
.laeuft .punkt.ruhig { animation: none; background: var(--disabled-text-color, #898781); }
@media (prefers-reduced-motion: reduce) { .laeuft .punkt { animation: none; } }
button:focus-visible, [role="button"]:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 2px; }
.hilfen:empty { display: none; }
.hk-knopf { flex: none; align-self: center; width: 40px; height: 40px; margin: -9px -8px -9px auto; padding: 0; border: 0; border-radius: 50%; background: none; color: var(--success-color, #43a047); cursor: pointer; display: inline-grid; place-items: center; font: inherit; vertical-align: middle; }
.hk-knopf ha-icon, h2 .hk-knopf ha-icon, h3 .hk-knopf ha-icon, h4 .hk-knopf ha-icon { --mdc-icon-size: 22px; color: var(--success-color, #43a047); }
.hk-knopf:hover, .hk-knopf:focus-visible { background: color-mix(in srgb, var(--success-color, #43a047) 18%, transparent); outline: none; }
.hk-kopf { display: flex; align-items: center; gap: 6px; }
.hk-text { margin: 6px 0 8px; border: 2px solid var(--success-color, #43a047); border-radius: 10px; overflow: hidden; background: color-mix(in srgb, var(--success-color, #43a047) 9%, var(--card-background-color, #fff)); font-weight: 400; text-align: left; }
.hk-text[hidden] { display: none; }
.hk-inhalt { padding: 8px 12px; font-size: 13px; line-height: 1.45; color: var(--primary-text-color); }
.hk-inhalt ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 5px; } .hk-inhalt p { margin: 6px 0 0; } .hk-inhalt b { font-weight: 600; }
.hk-zu { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 26px; margin: 0; padding: 2px 12px; border: 0; border-radius: 0; background: var(--success-color, #43a047); color: #fff; font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; text-align: left; --mdc-icon-size: 16px; }
.hk-zu ha-icon { color: #fff; --mdc-icon-size: 16px; }
.hk-text p { margin: 8px 2px 0; line-height: 1.4; } .hk-text ul { margin: 0; padding-left: 18px; line-height: 1.4; } .hk-text li { margin-bottom: 5px; }
.kopf > .hk-knopf { margin: -9px -6px -9px 0; align-self: center; }
.kopf > .titel { flex: 1; min-width: 0; }
details.pebs-hilfe { border: 1px dashed var(--divider-color); border-radius: 10px; padding: 6px 10px; }
details.pebs-hilfe > summary { cursor: pointer; list-style: none; display: flex; gap: 6px; align-items: center; color: var(--primary-color); font-size: 13px; font-weight: 500; }
details.pebs-hilfe > summary::-webkit-details-marker { display: none; }
details.pebs-hilfe > summary ha-icon { --mdc-icon-size: 18px; flex: none; }
details.pebs-hilfe .pebs-hilfe-pfeil { margin-left: auto; transition: transform .2s; }
details.pebs-hilfe[open] .pebs-hilfe-pfeil { transform: rotate(180deg); }
.pebs-hilfe-text { font-size: 13px; line-height: 1.45; padding-top: 6px; color: var(--primary-text-color); }
.pebs-hilfe-text ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 5px; }
.pebs-hilfe-text p { margin: 6px 0 0; } .pebs-hilfe-text b { font-weight: 600; }
`;

// ------------------------------------------------------------------ Position halten (gleich in allen peBs-Karten)
// Was man antippt, bleibt beim Neuzeichnen der Karte genau an seiner Stelle auf dem Bildschirm – auch wenn sie kurz
// nachlädt (solange hält die Karte ihre Höhe). Verschwindet es (z. B. ein erledigter Eintrag), rückt das Nächste an
// seine Stelle. Zeichnet die Karte ohne Tippen neu (neue Daten), bleibt stehen, was oben im Bild ist. Rollt man selbst
// (Wischen, Mausrad, Tasten), tippt man außerhalb der Karte oder ändert sich die Größe des Bildes (Tastatur auf dem
// Handy), hält der Baustein nichts mehr fest; Elemente in einem Fenster über der Seite hält er nie. Von selbst rollt
// eine Karte nie mehr ganz nach oben: PebsPosition.zeigen(el) bringt Aufgeklapptes nur so weit ins Bild, dass sein
// Anfang zu sehen ist ({ ganz: true }: das ganze Element, wenn es passt); nur Sprünge aus einer anderen Karte dürfen
// mit { oben: true } an den oberen Rand. Erkannt werden Elemente am Merkmal (data-…, id, name, for, href; sonst Tag und
// Klassen) und ihrer Nummer darunter – so übersteht der Halt das Neuzeichnen (innerHTML).
// „Weitere zeigen“ (Attribut data-pebs-weiter am Knopf, bei Umschaltern nur im zugeklappten Zustand): gehalten wird,
// was über dem Knopf steht, nicht der Knopf oder das Nächste – neue Zeilen wachsen nach unten, die Ansicht bleibt stehen.
// Einbinden: PebsPosition.anbinden(this.shadowRoot) direkt nach attachShadow; mehrfaches Anbinden schadet nicht.
class PebsPosition {
  static anbinden(wurzel) {
    if (!wurzel || typeof MutationObserver === "undefined" || typeof wurzel.addEventListener !== "function") return null;
    let p = PebsPosition.gebunden.get(wurzel);
    if (!p) {
      try {
        p = new PebsPosition(wurzel);
      } catch (_e) {
        return null; // Tests ohne echtes DOM: ohne Halt
      }
      PebsPosition.gebunden.set(wurzel, p);
    }
    return p;
  }

  // Element ins Bild bringen, ohne zu springen: nur wenn sein Anfang nicht zu sehen ist, und nur so weit wie nötig.
  static zeigen(el, { oben = false, ganz = false, glatt = true } = {}) {
    if (!el?.isConnected || typeof el.getBoundingClientRect !== "function") return;
    for (const w of [el.shadowRoot, el.getRootNode?.()]) {
      const p = w && PebsPosition.gebunden.get(w);
      if (!p) continue;
      p.loslassen(); // die Karte will selbst dorthin – nichts mehr festhalten …
      p.frei = Date.now() + 1200; // … auch nicht beim gleich folgenden Neuzeichnen
    }
    const r = el.getBoundingClientRect();
    if (!r.height && !r.width) return;
    const kopf = PebsPosition.kopf(el);
    const hoehe = window.innerHeight || document.documentElement.clientHeight || 0;
    let dy = 0;
    if (oben || r.top < kopf) dy = r.top - kopf - 8;
    else {
      // so viel vom Anfang soll zu sehen sein: ein Drittel des Bildes – mit ganz das ganze Element, wenn es passt
      const passt = ganz && r.height <= hoehe - kopf - 16;
      const anfang = passt ? r.height : Math.min(r.height, Math.max(80, (hoehe - kopf) * 0.33));
      if (r.top + anfang > hoehe) dy = Math.min(r.top + anfang - hoehe + 8, r.top - kopf - 8);
    }
    if (Math.abs(dy) >= 1) PebsPosition.rollen(el, dy, glatt);
  }

  // Unterkante der Kopfleiste von Home Assistant (Titel und Tabs) – darunter beginnt das Sichtbare
  static kopf(start) {
    let n = start;
    for (let i = 0; i < 40 && n; i += 1) {
      const host = n.getRootNode?.()?.host;
      if (!host) break;
      if (host.localName === "hui-root") {
        const r = host.shadowRoot?.querySelector(".header")?.getBoundingClientRect();
        if (r) return r.height > 0 ? Math.max(0, r.bottom) : 0;
        break;
      }
      n = host;
    }
    try {
      const h = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--header-height"));
      return Number.isFinite(h) && h > 0 ? h : 56;
    } catch (_e) {
      return 56;
    }
  }

  // Der Bereich, in dem die Karte rollt (in Home Assistant meist die ganze Seite)
  static rollbar(start) {
    for (let n = start; n;) {
      n = n.assignedSlot || n.parentElement || n.parentNode?.host || null;
      if (!n || n === document.body || n === document.documentElement) break;
      let oy = "";
      try {
        oy = getComputedStyle(n).overflowY;
      } catch (_e) {
        oy = "";
      }
      if (["auto", "scroll", "overlay"].includes(oy) && n.scrollHeight > n.clientHeight + 1) return n;
    }
    return document.scrollingElement || document.documentElement;
  }

  // Rollen; gibt den Bereich zurück und wie weit er sich (sofort) bewegt hat
  static rollen(start, dy, glatt = false) {
    const s = PebsPosition.rollbar(start);
    const vorher = s.scrollTop;
    let ruhig = false;
    try {
      ruhig = matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch (_e) {
      ruhig = false;
    }
    try {
      s.scrollBy({ top: dy, behavior: glatt && !ruhig ? "smooth" : "instant" });
    } catch (_e) {
      s.scrollTop += dy;
    }
    return { s, bewegt: s.scrollTop - vorher };
  }

  // Merkmal eines Elements, das das Neuzeichnen übersteht (leer: keins)
  static merkmal(el) {
    if (!el || el.nodeType !== 1 || !el.attributes) return "";
    const teile = [];
    for (const a of el.attributes) {
      const stark = (a.name.startsWith("data-") && !a.name.startsWith("data-pebs")) ||
        ["id", "name", "for", "href"].includes(a.name);
      if (stark && a.value.length <= 300) teile.push(`[${a.name}="${window.CSS.escape(a.value)}"]`);
    }
    if (teile.length) return el.localName + teile.join("");
    const klassen = [...(el.classList || [])].filter((k) => !/^(auf|zu|offen|aktiv|an|aus|busy|laeuft|neu|gewaehlt|markiert)$/.test(k));
    return klassen.length ? el.localName + klassen.map((k) => `.${window.CSS.escape(k)}`).join("") : "";
  }

  static global() {
    if (PebsPosition.angemeldet) return;
    PebsPosition.angemeldet = true;
    const nutzer = () => {
      const t = Date.now();
      for (const p of PebsPosition.alle) {
        if (!p.wurzel.host?.isConnected) PebsPosition.alle.delete(p); // kommt beim nächsten Tippen wieder dazu
        p.bewegt = t;
        p.loslassen();
      }
    };
    let startY = null;
    window.addEventListener("wheel", nutzer, { passive: true, capture: true });
    window.addEventListener("touchstart", (ev) => { startY = ev.touches?.[0]?.clientY ?? null; }, { passive: true, capture: true });
    window.addEventListener("touchmove", (ev) => {
      const y = ev.touches?.[0]?.clientY;
      if (startY === null || y === undefined || Math.abs(y - startY) > 10) nutzer(); // kleines Zittern beim Tippen zählt nicht
    }, { passive: true, capture: true });
    window.addEventListener("keydown", (ev) => {
      const t = ev.composedPath?.()[0];
      if (t && (t.isContentEditable || ["input", "textarea", "select"].includes(t.localName))) return;
      if (["PageDown", "PageUp", "ArrowDown", "ArrowUp", "Home", "End", " "].includes(ev.key)) nutzer();
    }, true);
    // Ein Tipp außerhalb einer Karte (auch auf die Bildlaufleiste) beendet ihren Halt
    window.addEventListener("pointerdown", (ev) => {
      const pfad = ev.composedPath?.() || [];
      for (const p of PebsPosition.alle) if (!pfad.includes(p.wurzel)) p.loslassen();
    }, { passive: true, capture: true });
    // Tastatur auf dem Handy, Drehen, anderes Fenster: das Bild ändert sich – der Browser rollt dann selbst
    window.addEventListener("resize", nutzer, { passive: true });
    window.visualViewport?.addEventListener("resize", nutzer, { passive: true });
  }

  constructor(wurzel) {
    this.wurzel = wurzel;
    this.halt = null; // nach dem Tippen: { kette, seit, ende, max, hoehe }
    this.oben = null; // ohne Tippen: was oben im Bild ist
    this.bewegt = 0;
    this.gerollt = 0;
    this.min = null;
    this.box = null;
    this.uhr = null;
    this.bild = 0;
    this.frei = 0; // bis dahin hält der Baustein nichts fest (die Karte rollt selbst, zeigen)
    const merken = (ev) => this.tippen(ev);
    wurzel.addEventListener("pointerdown", merken, true);
    wurzel.addEventListener("click", merken, true);
    wurzel.addEventListener("change", merken, true);
    wurzel.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") merken(ev); }, true);
    PebsPosition.global();
    this.zeichnenAbfangen();
    this.beob = new MutationObserver(() => this.neu());
    this.beob.observe(wurzel, { childList: true, subtree: true });
  }

  // Zeichnet die Karte alles neu (wurzel.innerHTML = …), ist die neue ha-card einen Moment lang leer. Der Browser
  // rollte dann ganz nach oben. Deshalb vorher die Höhe festhalten; neu() gibt sie wieder frei.
  zeichnenAbfangen() {
    const art = typeof ShadowRoot === "undefined" ? null : Object.getOwnPropertyDescriptor(ShadowRoot.prototype, "innerHTML")
      || Object.getOwnPropertyDescriptor(window.Element?.prototype || {}, "innerHTML");
    if (!art?.set || !(this.wurzel instanceof ShadowRoot)) return;
    const p = this;
    Object.defineProperty(this.wurzel, "innerHTML", {
      configurable: true,
      get() { return art.get.call(this); },
      set(html) {
        const host = this.host;
        if (!p.min && host?.isConnected && host.style) {
          const h = host.getBoundingClientRect().height;
          if (h && PebsPosition.rollbar(host).scrollTop >= 1) {
            p.min = { alt: host.style.minHeight };
            host.style.minHeight = `${Math.round(h)}px`;
          }
        }
        art.set.call(this, html);
      },
    });
  }

  // Die neue ha-card, solange sie ihren Inhalt noch nicht zeigt (Lit zeichnet erst im nächsten Schritt)
  unfertig() {
    const k = this.wurzel.querySelector("ha-card");
    return k?.shadowRoot && !k.shadowRoot.querySelector("slot") ? k : null;
  }

  tippen(ev) {
    const jetzt = Date.now();
    if (ev.type !== "pointerdown" && this.halt && jetzt - this.halt.seit < 800) return; // schon gemerkt
    const host = this.wurzel.host;
    if (!host?.isConnected) return;
    const pfad = ev.composedPath?.() || [];
    const ziel = pfad.find((n) => n?.nodeType === 1 && n.getRootNode?.() === this.wurzel);
    const kette = [];
    for (let el = ziel; el && kette.length < 8; el = el.parentElement) {
      const k = this.eintrag(el);
      if (k) kette.push(k);
    }
    // Eindeutige Merkmale (data-…, id) zuerst: Klassen allein treffen nach dem Aufklappen leicht die nächste Zeile
    kette.sort((a, b) => b.sel.includes("[") - a.sel.includes("["));
    const oben = this.obenFinden();
    if (oben) kette.push(oben); // zur Not: was oben im Bild ist
    const weiter = pfad.find((n) => n?.nodeType === 1 && n.hasAttribute?.("data-pebs-weiter"));
    const fest = weiter ? this.darueber(weiter) : null;
    if (fest) kette.splice(0, kette.length, fest);
    if (!kette.length) return;
    PebsPosition.alle.add(this);
    this.anschliessen();
    this.mindestEnde();
    this.halt = { kette, seit: jetzt, ende: jetzt + PebsPosition.FENSTER, max: jetzt + PebsPosition.MAX,
      hoehe: host.getBoundingClientRect().height || 0 };
    this.wecker();
  }

  // Was über einem Knopf „Weitere zeigen“ steht (am Knopf hochsteigen, bis davor etwas mit Merkmal kommt)
  darueber(knopf) {
    for (let n = knopf; n && n.getRootNode?.() === this.wurzel; n = n.parentElement) {
      const oben = n.getBoundingClientRect().top;
      for (let v = n.previousElementSibling; v; v = v.previousElementSibling) {
        const k = v.getBoundingClientRect().bottom <= oben + 1 ? this.eintrag(v) : null;
        if (k) return { ...k, danach: null, davor: null };
      }
    }
    return null;
  }

  eintrag(el) {
    const sel = PebsPosition.merkmal(el);
    if (!sel) return null;
    const r = el.getBoundingClientRect();
    if (!r.height && !r.width) return null;
    return { sel, nr: this.nummer(el, sel), top: r.top, danach: this.nachbar(el, "nextElementSibling"),
      davor: this.nachbar(el, "previousElementSibling") };
  }

  nachbar(el, richtung) {
    let n = el[richtung];
    for (let i = 0; n && i < 6; i += 1, n = n[richtung]) {
      const sel = PebsPosition.merkmal(n);
      const r = n.getBoundingClientRect();
      if (sel && (r.height || r.width)) return { sel, nr: this.nummer(n, sel), top: r.top };
    }
    return null;
  }

  nummer(el, sel) {
    try {
      return Math.max(0, [...this.wurzel.querySelectorAll(sel)].indexOf(el));
    } catch (_e) {
      return 0;
    }
  }

  finden(sel, nr) {
    try {
      return this.wurzel.querySelectorAll(sel)[nr] || null;
    } catch (_e) {
      return null;
    }
  }

  // Nach dem Neuzeichnen (MutationObserver – noch vor dem nächsten Bild)
  neu(versuch = 0) {
    const jetzt = Date.now();
    if (this.halt && jetzt > this.halt.ende) this.loslassen(false);
    const host = this.wurzel.host;
    if (!host?.isConnected) {
      this.mindestEnde();
      return;
    }
    const karte = versuch < 5 ? this.unfertig() : null;
    if (karte) { // erst messen, wenn die ha-card fertig ist – noch vor dem nächsten Bild, notfalls im nächsten
      const weiter = () => this.neu(versuch + 1);
      if (versuch < 4) Promise.resolve(karte.updateComplete).then(weiter, weiter);
      else requestAnimationFrame(weiter);
      return;
    }
    PebsPosition.alle.add(this);
    this.anschliessen(); // ab jetzt merkt sich der Baustein beim Rollen, was oben im Bild ist
    if (jetzt < this.frei) {
      // die Karte rollt gerade selbst (zeigen) – nichts festhalten
    } else if (this.halt) {
      this.halt.ende = Math.min(this.halt.max, Math.max(this.halt.ende, jetzt + PebsPosition.NACHLAUF));
      this.mindestHalten(); // erst die Höhe halten, dann messen – sonst rollt der Browser schon nach oben
      if (this.halten(this.halt.kette, true)) this.mindestEnde();
      this.wecker();
    } else if (this.oben && jetzt - this.bewegt > 400 && jetzt - this.gerollt > 200) {
      this.halten([this.oben], false); // nicht, während die Seite noch rollt (Schwung nach dem Wischen)
    }
    if (!this.halt) this.mindestEnde();
    this.oben = this.obenFinden();
  }

  halten(kette, tipp) {
    for (const k of kette) {
      let el = this.finden(k.sel, k.nr);
      let soll = k.top;
      if (!el && k.danach) el = this.finden(k.danach.sel, k.danach.nr); // das Nächste rückt an die Stelle
      if (!el && k.davor) {
        el = this.finden(k.davor.sel, k.davor.nr);
        soll = k.davor.top;
      }
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (!r.height && !r.width) continue;
      const dy = r.top - soll;
      if (Math.abs(dy) < 1) return true;
      const { s, bewegt } = PebsPosition.rollen(this.wurzel.host, dy, false);
      if (Math.abs(bewegt) >= 1 && Math.abs(el.getBoundingClientRect().top - r.top) < 0.5) {
        // bleibt beim Rollen stehen (z. B. in einem Fenster über der Seite): zurück, das Nächste versuchen
        try {
          s.scrollBy({ top: -bewegt, behavior: "instant" });
        } catch (_e) {
          s.scrollTop -= bewegt;
        }
        continue;
      }
      return true;
    }
    return !tipp;
  }

  // Was oben im Bild ist (nur wenn die Karte oben aus dem Bild ragt)
  obenFinden() {
    const host = this.wurzel.host;
    if (!host?.isConnected || typeof this.wurzel.elementFromPoint !== "function") return null;
    const kopf = PebsPosition.kopf(host);
    const h = host.getBoundingClientRect();
    if (h.top >= kopf || h.bottom <= kopf + 20) return null;
    const x = Math.min(Math.max(h.left + h.width / 2, 1), (window.innerWidth || 1) - 1);
    let el = this.wurzel.elementFromPoint(x, kopf + 12);
    for (; el && el.getRootNode?.() === this.wurzel; el = el.parentElement) {
      const k = this.eintrag(el);
      if (k) return k;
    }
    return null;
  }

  anschliessen() {
    const s = PebsPosition.rollbar(this.wurzel.host);
    if (s === this.box) return;
    const auf = s === document.scrollingElement || s === document.documentElement ? window : s;
    if (this.box) (this.box === document.scrollingElement || this.box === document.documentElement ? window : this.box)
      .removeEventListener("scroll", this.beimRollen);
    this.beimRollen = this.beimRollen || (() => {
      this.gerollt = Date.now();
      if (this.bild) return;
      this.bild = requestAnimationFrame(() => {
        this.bild = 0;
        if (!this.halt) this.oben = this.obenFinden();
      });
    });
    auf.addEventListener("scroll", this.beimRollen, { passive: true });
    this.box = s;
  }

  mindestHalten() {
    const host = this.wurzel.host;
    if (this.min || !host?.style || !this.halt?.hoehe) return;
    this.min = { alt: host.style.minHeight };
    host.style.minHeight = `${Math.round(this.halt.hoehe)}px`;
  }

  mindestEnde() {
    const host = this.wurzel.host;
    if (!this.min) return;
    if (host?.style) host.style.minHeight = this.min.alt;
    this.min = null;
  }

  wecker() {
    clearTimeout(this.uhr);
    const h = this.halt;
    if (!h) return;
    this.uhr = setTimeout(() => {
      if (this.halt === h && Date.now() >= h.ende) this.loslassen();
      else if (this.halt === h) this.wecker();
    }, Math.max(50, h.ende - Date.now() + 20));
  }

  loslassen(freigeben = true) {
    this.halt = null;
    clearTimeout(this.uhr);
    if (freigeben) this.mindestEnde();
  }
}
PebsPosition.gebunden = new WeakMap();
PebsPosition.alle = new Set();
PebsPosition.angemeldet = false;
PebsPosition.FENSTER = 2500; // so lange nach dem Tippen hält der Baustein fest …
PebsPosition.NACHLAUF = 1500; // … und nach jedem Neuzeichnen noch so lange (die Antwort des Diensts kommt später) …
PebsPosition.MAX = 10000; // … höchstens aber so lange

// ------------------------------------------------------------------ ✕ zum Leeren (gleich in allen peBs-Karten)
// Jedes Eingabe- und Suchfeld (Text, Zahl, Suche, E-Mail, Telefon, Passwort, mehrzeilig) zeigt rechts ein ✕, sobald etwas
// drinsteht: in Suchfeldern immer, in den anderen Feldern, solange man darin schreibt (am Rechner auch beim Darüberfahren).
// Ein Tipp aufs ✕ leert das Feld und meldet das der Karte wie getippt: „input“ sofort, „change“ beim Verlassen des Felds –
// oder sofort, wenn das Feld nicht ausgewählt war. Ein Suchfeld, das nicht ausgewählt war, wird dabei nicht ausgewählt
// (am Handy geht keine Tastatur auf). Strg+Z direkt danach holt den Text zurück. Am Aufbau der Karte ändert sich nichts:
// Das ✕ ist ein Hintergrundbild im Feld, ein Tipp in seinen Bereich wird abgefangen. Ohne ✕ bleiben Datum und Uhrzeit,
// schreibgeschützte Felder und Felder mit data-pebs-x="aus" (z. B. mit eigenem Knopf zum Leeren).
// Einbinden: PebsLeeren.anbinden(shadowRoot) – auch für Fenster mit eigener Wurzel; mehrfaches Anbinden schadet nicht.
class PebsLeeren {
  static anbinden(wurzel) {
    if (!wurzel) return null;
    let l = PebsLeeren.gebunden.get(wurzel);
    if (!l) {
      l = new PebsLeeren(wurzel);
      PebsLeeren.gebunden.set(wurzel, l);
    }
    return l;
  }

  constructor(wurzel) {
    this.wurzel = wurzel;
    this.treffer = null;
    this.ueber = null;
    try {
      const blatt = new CSSStyleSheet();
      blatt.replaceSync(PebsLeeren.stil());
      wurzel.adoptedStyleSheets = [...(wurzel.adoptedStyleSheets || []), blatt];
    } catch (e) {
      return; // ältere Browser oder Tests ohne echtes DOM: ohne ✕
    }
    if (typeof wurzel.addEventListener !== "function") return;
    this.markieren(wurzel);
    if (typeof MutationObserver !== "undefined") {
      new MutationObserver((liste) => {
        for (const m of liste) for (const n of m.addedNodes) if (n.nodeType === 1) this.markieren(n);
      }).observe(wurzel, { childList: true, subtree: true });
    }
    const an = (art, f) => wurzel.addEventListener(art, f, true);
    an("pointerdown", (e) => this.runter(e));
    an("mousedown", (e) => {
      // Ohne frisches pointerdown hier prüfen: Am Handy schluckt der Griff zum Vergrößern niedriger Textfelder (unten rechts,
      // für Finger größer) die Berührung, nur mousedown und click kommen an (seit 28.12.2026).
      const t = this.treffer;
      if (!t || t.el !== e.target || Date.now() - t.zeit > 2500) this.runter(e);
      if (this.treffer && this.treffer.el === e.target) e.preventDefault(); // Fokus und Einfügemarke bleiben, wo sie sind
    });
    an("click", (e) => this.klick(e));
    an("pointerover", (e) => {
      if (e.pointerType === "mouse") this.breite(e.target);
    });
    an("pointermove", (e) => this.zeiger(e));
    an("pointerout", (e) => {
      if (e.target === this.ueber) this.zeiger(null);
    });
    an("focusin", (e) => this.breite(e.target));
    an("focusout", (e) => this.verlassen(e.target));
    an("input", (e) => {
      if (e.isTrusted && e.target) delete e.target._pebsLeerAlt; // danach selbst getippt: Strg+Z wie gewohnt
      if (e.target && e.target.localName === "textarea") this.breite(e.target); // Rollbalken kann dazukommen
    });
    an("change", (e) => {
      if (e.target) delete e.target._pebsLeerOffen;
    });
    an("keydown", (e) => this.taste(e));
  }

  static feld(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.localName === "textarea") return true;
    return el.localName === "input" && PebsLeeren.TYPEN.includes(el.type);
  }

  static suche(el) {
    if (el.type === "search" || el.getAttribute("role") === "searchbox") return true;
    const d = el.dataset ? Object.values(el.dataset) : [];
    const text = [el.name, el.getAttribute("class"), el.getAttribute("aria-label"), el.getAttribute("placeholder"), ...d].join(" ");
    return /such|search|filter/i.test(text);
  }

  // Felder kennzeichnen; ohne Platzhalter bekommen sie einen leeren, damit :placeholder-shown „leer“ anzeigt
  markieren(knoten) {
    const liste = PebsLeeren.feld(knoten) ? [knoten] : knoten.querySelectorAll ? knoten.querySelectorAll("input, textarea") : [];
    for (const el of liste) {
      if (!PebsLeeren.feld(el) || el.hasAttribute("data-pebs-x")) continue;
      const suche = PebsLeeren.suche(el);
      el.setAttribute("data-pebs-x", suche ? "suche" : "");
      if (!(el.getAttribute("placeholder") || "").trim()) el.setAttribute("placeholder", " ");
      if (suche && el.isConnected) this.breite(el);
    }
  }

  aktiv(el) {
    const a = el && el.getAttribute("data-pebs-x");
    return a !== null && a !== undefined && a !== "aus";
  }

  // Schmale Felder bekommen ein kleineres ✕; in mehrzeiligen Feldern rückt es links neben den Rollbalken
  breite(el) {
    if (!PebsLeeren.feld(el) || !this.aktiv(el)) return;
    if (el.localName === "textarea") {
      const st = getComputedStyle(el);
      const rb = el.offsetWidth - el.clientWidth - (parseFloat(st.borderLeftWidth) || 0) - (parseFloat(st.borderRightWidth) || 0);
      const neu = rb > 0 ? `${rb}px` : "";
      if (el.style.getPropertyValue("--pebs-x-rb") !== neu) {
        if (neu) el.style.setProperty("--pebs-x-rb", neu);
        else el.style.removeProperty("--pebs-x-rb");
      }
      return;
    }
    const w = el.offsetWidth;
    if (w) el.toggleAttribute("data-pebs-x-eng", w < 110);
  }

  leer(el) {
    try {
      return el.matches(":placeholder-shown");
    } catch (e) {
      return !el.value;
    }
  }

  // Ist das ✕ gerade zu sehen?
  sichtbar(el, e) {
    if (!this.aktiv(el) || el.readOnly || el.disabled || this.leer(el)) return false;
    if (el.getAttribute("data-pebs-x") === "suche" || this.wurzel.activeElement === el) return true;
    if (!e || e.pointerType !== "mouse") return false;
    try {
      return matchMedia("(any-hover: hover)").matches;
    } catch (x) {
      return true;
    }
  }

  // Liegt der Zeiger auf dem ✕? Rechts im Feld, bei mehrzeiligen Feldern oben rechts
  imX(el, e) {
    const r = el.getBoundingClientRect();
    if (!r.width) return false;
    const st = getComputedStyle(el);
    const rechts = el.localName === "textarea" // mehrzeilig: links vom Rollbalken
      ? r.left + (parseFloat(st.borderLeftWidth) || 0) + el.clientWidth
      : r.right - (parseFloat(st.borderRightWidth) || 0);
    const breite = el.hasAttribute("data-pebs-x-eng") ? 26 : 34;
    if (e.clientX < rechts - breite || e.clientX > rechts + 1) return false;
    if (el.localName === "textarea") return e.clientY <= r.top + (parseFloat(st.borderTopWidth) || 0) + 34;
    return true;
  }

  runter(e) {
    this.treffer = null;
    const el = e.target;
    if (e.button || !PebsLeeren.feld(el) || !this.sichtbar(el, e) || !this.imX(el, e)) return;
    this.treffer = { el, fokus: this.wurzel.activeElement === el, zeit: Date.now() };
  }

  klick(e) {
    const t = this.treffer;
    this.treffer = null;
    if (!t || t.el !== e.target || e.button || Date.now() - t.zeit > 2500 || !this.imX(t.el, e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.leeren(t.el, t.fokus);
  }

  leeren(el, fokus) {
    el._pebsLeerAlt = el.value;
    el.value = "";
    this.melden(el, fokus);
    if (fokus && !el.isConnected) this.wiederfinden(el); // die Karte hat das Feld neu gezeichnet: dort weiterschreiben
  }

  // input sofort; change beim Verlassen des Felds wie beim Tippen – oder sofort, wenn es nicht ausgewählt ist
  melden(el, fokus) {
    let ereignis;
    try {
      ereignis = new InputEvent("input", { bubbles: true, composed: true, inputType: "deleteContentBackward" });
    } catch (x) {
      ereignis = new Event("input", { bubbles: true, composed: true });
    }
    el.dispatchEvent(ereignis);
    if (fokus && el.isConnected && this.wurzel.activeElement === el) el._pebsLeerOffen = true;
    else el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  verlassen(el) {
    if (!el || !el._pebsLeerOffen) return;
    delete el._pebsLeerOffen;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  wiederfinden(alt) {
    const merkmal = (el) => [el.localName, el.type, el.name, el.getAttribute("class"),
      ...[...el.attributes].filter((a) => a.name.startsWith("data-") && !a.name.startsWith("data-pebs-x")).map((a) => `${a.name}=${a.value}`)].join("|");
    const m = merkmal(alt);
    const gleich = [...this.wurzel.querySelectorAll("input, textarea")].filter((el) => merkmal(el) === m);
    if (gleich.length === 1) {
      try {
        gleich[0].focus({ preventScroll: true });
      } catch (x) {
        /* nichts */
      }
    }
  }

  // Strg+Z gleich nach dem Leeren holt den Text zurück
  taste(e) {
    const el = e.target;
    if (!el || el._pebsLeerAlt === undefined || el.value !== "") return;
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || String(e.key).toLowerCase() !== "z") return;
    e.preventDefault();
    const alt = el._pebsLeerAlt;
    delete el._pebsLeerAlt;
    el.value = alt;
    const offen = el._pebsLeerOffen;
    delete el._pebsLeerOffen;
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    if (!offen) el.dispatchEvent(new Event("change", { bubbles: true })); // war das Leeren schon gemeldet, auch das Zurückholen
  }

  // Maus über dem ✕: Hand als Zeiger, ✕ dunkler
  zeiger(e) {
    const el = e && e.pointerType === "mouse" && PebsLeeren.feld(e.target) && this.sichtbar(e.target, e) && this.imX(e.target, e)
      ? e.target : null;
    if (el === this.ueber) return;
    if (this.ueber) this.ueber.removeAttribute("data-pebs-x-ueber");
    this.ueber = el;
    if (el) el.setAttribute("data-pebs-x-ueber", "");
  }

  static stil() {
    const bild = (deckung) => `url("data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><circle cx='12' cy='12' r='10' fill='#7a7a7a' fill-opacity='${deckung}'/>`
      + "<path d='M8.2 8.2l7.6 7.6M15.8 8.2l-7.6 7.6' stroke='#fff' stroke-width='2.2' stroke-linecap='round'/></svg>")}")`;
    const v = '[data-pebs-x]:not([data-pebs-x="aus"]):not(:placeholder-shown):read-write';
    const zu = (z) => [`${v}:is(:focus, [data-pebs-x="suche"])${z}`];
    const ueber = (z) => [`${v}:hover${z}`];
    const regel = (sel, inhalt) => `${sel.join(", ")} { ${inhalt} }`;
    const an = `padding-right:30px !important; background-image:${bild(0.6)} !important; background-repeat:no-repeat !important;
      background-size:18px 18px !important; background-position:right 7px center !important; background-origin:padding-box !important;`;
    const eng = "padding-right:24px !important; background-size:15px 15px !important; background-position:right 5px center !important;";
    const oben = "background-position:right calc(7px + var(--pebs-x-rb, 0px)) top 7px !important;";
    const ohneDreher = "-webkit-appearance:none; appearance:none; margin:0;";
    return `
      ${regel(zu(""), an)}
      ${regel(zu("[data-pebs-x-eng]"), eng)}
      ${regel(zu("").map((s) => `textarea${s}`), oben)}
      ${regel(zu("[data-pebs-x-eng]").map((s) => `input[type="number"]${s}::-webkit-inner-spin-button`), ohneDreher)}
      @media (any-hover: hover) {
        ${regel(ueber(""), an)}
        ${regel(ueber("[data-pebs-x-eng]"), eng)}
        ${regel(ueber("").map((s) => `textarea${s}`), oben)}
        ${regel(ueber("[data-pebs-x-eng]").map((s) => `input[type="number"]${s}::-webkit-inner-spin-button`), ohneDreher)}
        ${v}[data-pebs-x-ueber] { cursor:pointer !important; background-image:${bild(0.9)} !important; }
      }
      textarea[data-pebs-x]:not([data-pebs-x="aus"]):read-write { padding-right:30px !important; }
      input[type="search"][data-pebs-x]:not([data-pebs-x="aus"])::-webkit-search-cancel-button { -webkit-appearance:none; appearance:none; display:none; }
    `;
  }
}
PebsLeeren.TYPEN = ["text", "search", "number", "email", "url", "tel", "password"];
PebsLeeren.gebunden = new WeakMap();
// ------------------------------------------------------------------ Ende „✕ zum Leeren“

// ------------------------------------------------------------------ Markieren und kopieren (gleich in allen peBs-Karten)
// Home Assistant sperrt im Dashboard das Markieren (hui-root: user-select:none). Der Baustein macht Texte und Zahlen der
// Karte wieder markierbar (am Handy lange drücken, am Rechner ziehen oder doppelklicken); Knöpfe, Reiter und Schalter
// bleiben ausgenommen. Solange etwas markiert oder ein Zettel offen ist, hält halten() das Neuzeichnen an und holt es
// danach nach. Der Klick am Ende einer Markierung löst nichts aus. In Diagrammen öffnet ein Tipp auf einen Teil mit
// data-tip (HTML) oder SVG-<title> einen Zettel mit den Werten: Er bleibt stehen, bis woanders getippt wird, lässt sich
// markieren und kopiert mit „Kopieren“ alles. zeigen(html|{text}, ereignis, element[, behaelter]) öffnet ihn auch für eigene Tooltips.
// Optionen: nurIn = nur diese Teile markierbar, tips = eigene Tooltips der Karte (bei offenem Zettel ausgeblendet),
// aktionen = weitere Teile, die selbst etwas tun (dort kein Zettel), titel = auch der Hinweistext (title) von HTML-Teilen.
class PebsMarkieren {
  constructor(wurzel, optionen = {}) {
    this.wurzel = wurzel;
    this.opt = optionen;
    this.wartet = new Map(); // aufgeschobenes Neuzeichnen, je Aufruf nur das letzte
    this.zettelEl = null;
    this.tippsBlatt = null;
    try {
      const blatt = new CSSStyleSheet();
      blatt.replaceSync(PebsMarkieren.stil(optionen));
      const neu = [blatt];
      if (optionen.tips) {
        this.tippsBlatt = new CSSStyleSheet();
        this.tippsBlatt.replaceSync(`${optionen.tips} { visibility:hidden !important; }`);
        this.tippsBlatt.disabled = true;
        neu.push(this.tippsBlatt);
      }
      wurzel.adoptedStyleSheets = [...(wurzel.adoptedStyleSheets || []), ...neu];
    } catch (e) {
      /* ältere Browser: ohne eigenen Stil */
    }
    if (!wurzel || typeof wurzel.addEventListener !== "function") return; // ohne echtes DOM (Tests)
    wurzel.addEventListener("pointerdown", (e) => this._runter(e), true);
    wurzel.addEventListener("click", (e) => this._klickVorher(e), true);
    wurzel.addEventListener("click", (e) => this._klickNachher(e));
    PebsMarkieren.global();
  }

  static stil(o) {
    return `${o.nurIn || ":host"} { -webkit-user-select:text; user-select:text; -webkit-touch-callout:default; }
    ${PebsMarkieren.NICHT_MARKIERBAR} { -webkit-user-select:none; user-select:none; }
    input, textarea, [contenteditable]:not([contenteditable="false"]) { -webkit-user-select:text; user-select:text; }
    .pebs-mk-zettel { position:absolute; z-index:30; box-sizing:border-box; min-width:130px; max-width:min(300px, calc(100% - 8px));
      padding:8px 10px 6px; border-radius:10px; border:1px solid var(--divider-color, #ddd); text-align:left; white-space:normal;
      background:var(--card-background-color, var(--ha-card-background, #fff)); color:var(--primary-text-color, #212121);
      box-shadow:0 4px 14px rgba(0,0,0,.22); font-size:.82rem; line-height:1.4; font-weight:normal; letter-spacing:normal;
      -webkit-user-select:text; user-select:text; pointer-events:auto; cursor:auto; }
    .pebs-mk-inhalt { overflow-wrap:anywhere; }
    .pebs-mk-inhalt.pebs-mk-text { white-space:pre-line; }
    .pebs-mk-leiste { display:flex; justify-content:flex-end; gap:6px; margin-top:6px; }
    .pebs-mk-zettel button { all:unset; display:inline-flex; align-items:center; box-sizing:border-box; padding:3px 10px; min-height:26px;
      border-radius:13px; border:1px solid var(--divider-color, #ddd); font:inherit; font-size:.78rem; line-height:1.2;
      color:var(--primary-color, #03a9f4); background:transparent; cursor:pointer; -webkit-user-select:none; user-select:none; }
    .pebs-mk-zettel button:focus-visible { outline:2px solid var(--primary-color, #03a9f4); outline-offset:1px; }
    .pebs-mk-zettel button.pebs-mk-zu { color:var(--secondary-text-color, #727272); }`;
  }

  // Markierter Text in dieser Karte?
  markiert() {
    let s = null;
    try {
      s = this.wurzel.getSelection ? this.wurzel.getSelection() : document.getSelection();
    } catch (e) {
      s = null;
    }
    if (!s || s.isCollapsed || !s.rangeCount || !String(s).trim()) return false;
    const drin = (n) => !!n && (n === this.wurzel.host || this.wurzel.contains(n));
    if (drin(s.anchorNode) || drin(s.focusNode)) return true;
    try {
      const r = s.getComposedRanges ? s.getComposedRanges({ shadowRoots: [this.wurzel] })[0] : null;
      return !!r && (drin(r.startContainer) || drin(r.endContainer));
    } catch (e) {
      return false;
    }
  }

  belegt() {
    if (this.zettelEl && !this.zettelEl.isConnected) this.zettelZu(false);
    return !!this.zettelEl || this.markiert();
  }

  // Am Anfang des Neuzeichnens: if (this._mk.halten(() => this._render())) return; – später kommt jeder Aufruf einmal dran
  halten(weiter) {
    if (!this.belegt()) return false;
    const k = String(weiter);
    this.wartet.delete(k);
    this.wartet.set(k, weiter);
    PebsMarkieren.wartende.add(this);
    return true;
  }

  nachholen() {
    if (PebsMarkieren.unten || this.belegt()) return;
    PebsMarkieren.wartende.delete(this);
    const alle = [...this.wartet.values()];
    this.wartet.clear();
    alle.forEach((f) => {
      try {
        f();
      } catch (e) {
        console.error(e);
      }
    });
  }

  // Knopf antippen beendet die Markierung, damit er wirkt; in Text tippen erledigt der Browser selbst
  _runter(e) {
    if (e.button || !this.markiert()) return;
    let weg = !!this.opt.nurIn;
    for (const el of e.composedPath()) {
      if (el === this.wurzel) break;
      if (!el || el.nodeType !== 1) continue;
      if (el.matches(PebsMarkieren.STEUERUNG)) {
        weg = true;
        break;
      }
      const st = getComputedStyle(el);
      const us = st.userSelect || st.webkitUserSelect;
      if (us && us !== "auto") {
        weg = us === "none";
        break;
      }
    }
    if (weg) {
      try {
        document.getSelection().removeAllRanges();
      } catch (e2) {
        /* nichts */
      }
    }
  }

  // Ende einer Markierung (ziehen, doppelt oder dreifach klicken): nicht auf- und zuklappen oder auswählen
  _klickVorher(e) {
    if (e.button || !this.markiert()) return;
    let zusammenfassung = false;
    for (const el of e.composedPath()) {
      if (el === this.wurzel) break;
      if (!el || el.nodeType !== 1) continue;
      if (el.matches(PebsMarkieren.STEUERUNG)) return;
      if (el.localName === "summary") zusammenfassung = true;
    }
    e.stopImmediatePropagation();
    e.stopPropagation();
    if (zusammenfassung) e.preventDefault();
  }

  _klickNachher(e) {
    if (e.button || this.markiert()) return;
    let quelle = null;
    for (const el of e.composedPath()) {
      if (el === this.wurzel) break;
      if (!el || el.nodeType !== 1) continue;
      if (el.classList.contains("pebs-mk-zettel") || el.matches(PebsMarkieren.AKTION)) return;
      if (this.opt.aktionen && el.matches(this.opt.aktionen)) return;
      if (!quelle) quelle = PebsMarkieren.quelle(el, this.opt.titel);
    }
    if (!quelle) return;
    // erst nach den Klick-Handlern der Karte: zeichnet sie dabei neu, war es eine Aktion – dann kein Zettel
    const pfad = e.composedPath();
    const ort = { clientX: e.clientX, clientY: e.clientY, composedPath: () => pfad };
    setTimeout(() => {
      if (quelle.el.isConnected && !this.markiert()) {
        this.zeigen(quelle.html != null ? quelle.html : { text: quelle.text }, ort, quelle.el);
      }
    }, 0);
  }

  static quelle(el, mitTitel) {
    const tip = el.getAttribute("data-tip");
    if (tip && tip.trim()) return { el, html: tip };
    if (typeof SVGElement !== "undefined" && el instanceof SVGElement) {
      const t = [...el.children].find((k) => k.localName === "title");
      const text = t ? t.textContent.trim() : "";
      if (text) return { el, text };
    }
    const titel = mitTitel ? (el.getAttribute("title") || "").trim() : "";
    return titel ? { el, text: titel } : null;
  }

  // Zettel mit den Werten (html: Text mit HTML der Karte, sonst { text }); behaelter: wohin (auch die Wurzel selbst)
  zeigen(inhaltWert, ereignis, el, behaelter) {
    this.zettelZu(false);
    const pfad = ereignis && ereignis.composedPath ? ereignis.composedPath() : [];
    // Kind ohne eigenes Schatten-DOM (dort würde der Zettel nicht gezeigt), sonst die Wurzel selbst
    const ohne = (x) => x && x.nodeType === 1 && !x.shadowRoot && !/^(style|link|script|template)$/.test(x.localName);
    behaelter = behaelter
      || pfad.find((x) => x && x.localName === "ha-card" && this.wurzel.contains(x))
      || (el && el.closest && el.closest("ha-card"))
      || this.wurzel.querySelector("ha-card")
      || [...this.wurzel.children].find(ohne)
      || this.wurzel;
    const mass = behaelter.host || behaelter; // an der Wurzel selbst: an der Karte messen
    const z = document.createElement("div");
    z.className = "pebs-mk-zettel";
    z.setAttribute("role", "dialog");
    z.setAttribute("aria-label", "Werte");
    z.innerHTML = '<div class="pebs-mk-inhalt"></div><div class="pebs-mk-leiste">'
      + '<button type="button" class="pebs-mk-kopieren">Kopieren</button>'
      + '<button type="button" class="pebs-mk-zu" title="Schließen" aria-label="Schließen">✕</button></div>';
    const inhalt = z.firstElementChild;
    if (typeof inhaltWert === "string") inhalt.innerHTML = inhaltWert;
    else {
      inhalt.textContent = (inhaltWert && inhaltWert.text) || "";
      inhalt.classList.add("pebs-mk-text");
    }
    z.querySelector(".pebs-mk-kopieren").addEventListener("click", async (ev) => {
      ev.stopPropagation();
      const k = ev.currentTarget;
      const ok = await PebsMarkieren.kopieren(inhalt.innerText.trim());
      k.textContent = ok ? "✓ Kopiert" : "✗ Nicht kopiert";
      clearTimeout(k._uhr);
      k._uhr = setTimeout(() => { k.textContent = "Kopieren"; }, 1800);
    });
    z.querySelector(".pebs-mk-zu").addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.zettelZu();
    });
    if (getComputedStyle(mass).position === "static") mass.style.position = "relative";
    behaelter.appendChild(z);
    this.zettelEl = z;
    PebsMarkieren.offen.add(this);
    if (this.tippsBlatt) this.tippsBlatt.disabled = false;
    this._legen(z, mass, ereignis, el);
  }

  _legen(z, b, e, el) {
    const er = el && el.getBoundingClientRect ? el.getBoundingClientRect() : b.getBoundingClientRect();
    const x = e && e.clientX ? e.clientX : er.left + er.width / 2;
    const y = e && e.clientY ? e.clientY : er.top + er.height / 2;
    const br = b.getBoundingClientRect();
    const ox = br.left + b.clientLeft;
    const oy = br.top + b.clientTop;
    const zb = z.offsetWidth;
    const zh = z.offsetHeight;
    const bb = b.clientWidth;
    const bh = b.clientHeight;
    const links = Math.max(4, Math.min(x - ox - zb / 2, bb - zb - 4));
    let oben = y - oy + 16;
    if (oben + zh > bh - 4 && y - oy - zh - 16 >= 4) oben = y - oy - zh - 16;
    const st = getComputedStyle(b);
    const schneidet = st.overflowX !== "visible" || st.overflowY !== "visible";
    if (schneidet && (oben + zh > bh - 2 || oben < 2 || zb > bb - 8)) {
      // Karte zu klein und schneidet ab: über allem am Bildschirm festmachen
      z.style.position = "fixed";
      const fl = Math.max(4, Math.min(x - zb / 2, window.innerWidth - zb - 4));
      const fo = y + 16 + zh > window.innerHeight - 4 ? Math.max(4, y - zh - 16) : y + 16;
      z.style.left = `${fl}px`;
      z.style.top = `${fo}px`;
      const ist = z.getBoundingClientRect(); // ein Vorfahr mit transform verschiebt „fixed“ – ausgleichen
      z.style.left = `${2 * fl - ist.left}px`;
      z.style.top = `${2 * fo - ist.top}px`;
      return;
    }
    z.style.left = `${links}px`;
    z.style.top = `${oben}px`;
  }

  zettelZu(nachholen = true) {
    if (this.zettelEl) this.zettelEl.remove();
    this.zettelEl = null;
    PebsMarkieren.offen.delete(this);
    if (this.tippsBlatt) this.tippsBlatt.disabled = true;
    if (nachholen) PebsMarkieren.spaeter();
  }

  static async kopieren(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) {
      /* weiter mit dem alten Weg */
    }
    const feld = document.createElement("textarea");
    feld.value = text;
    feld.setAttribute("readonly", "");
    feld.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;";
    document.body.appendChild(feld);
    feld.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (e) {
      ok = false;
    }
    feld.remove();
    return ok;
  }

  static spaeter(ms = 150) {
    clearTimeout(PebsMarkieren.uhr);
    PebsMarkieren.uhr = setTimeout(() => [...PebsMarkieren.wartende].forEach((m) => m.nachholen()), ms);
  }

  static global() {
    if (PebsMarkieren.bereit || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    PebsMarkieren.bereit = true;
    document.addEventListener("selectionchange", () => PebsMarkieren.spaeter());
    window.addEventListener("pointerdown", (e) => {
      PebsMarkieren.unten = true;
      const pfad = e.composedPath();
      [...PebsMarkieren.offen].forEach((m) => {
        if (!pfad.includes(m.zettelEl)) m.zettelZu();
      });
      // Tipp außerhalb einer wartenden Karte beendet deren Markierung – wo nichts markierbar ist, hebt der Browser
      // sie sonst nicht auf und die Karte bliebe angehalten
      if (!e.button) {
        [...PebsMarkieren.wartende].forEach((m) => {
          if (!pfad.includes(m.wurzel.host) && m.markiert()) {
            try {
              document.getSelection().removeAllRanges();
            } catch (e2) {
              /* nichts */
            }
          }
        });
      }
    }, true);
    const hoch = () => {
      PebsMarkieren.unten = false;
      PebsMarkieren.spaeter(300);
    };
    window.addEventListener("pointerup", hoch, true);
    window.addEventListener("pointercancel", hoch, true);
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") [...PebsMarkieren.offen].forEach((m) => m.zettelZu());
    }, true);
  }
}
PebsMarkieren.wartende = new Set();
PebsMarkieren.offen = new Set();
PebsMarkieren.unten = false;
PebsMarkieren.LEER = { halten: () => false, zeigen() {}, zettelZu() {}, markiert: () => false };
PebsMarkieren.STEUERUNG = "button, a[href], input, select, textarea, label, option, [role=tab], [role=link], [role=menuitem], "
  + "[role=option], [role=checkbox], [role=switch], [role=slider], [contenteditable]:not([contenteditable=false]), ha-icon-button, "
  + "ha-button, mwc-button, ha-switch, ha-checkbox, ha-radio, ha-select, ha-textfield, ha-slider, ha-formfield";
PebsMarkieren.AKTION = `${PebsMarkieren.STEUERUNG}, summary, [role=button], [data-aktion], [data-action], [data-a], [data-tab], [data-pick], [onclick]`;
PebsMarkieren.NICHT_MARKIERBAR = "button, label, select, option, [role=tab], [role=switch], [role=checkbox], [draggable=true], "
  + "ha-icon, ha-svg-icon, ha-state-icon, ha-icon-button, ha-button, mwc-button, ha-switch, ha-checkbox, ha-radio, ha-slider, ha-select";
// ------------------------------------------------------------------ Ende „Markieren und kopieren“

// ------------------------------------------------------------------ Weitergeben (gleich in allen peBs-Karten)
// Unter jeder Einschätzung und jedem Eintrag – Befunden, Hinweisen, Empfehlungen, Fristen, Buchungen, Antworten von
// Claude … – stehen vier Knöpfe: „Kopieren“ legt Titel und Text in die Zwischenablage (auch ohne HTTPS). „Teilen“ schickt
// sie an eine App: in der Android-App von Home Assistant über die Android-Auswahl „Teilen mit …“ (ein intent:-Link, den
// die App an Android weiterreicht), im Browser mit HTTPS über die Teilen-Funktion des Systems, sonst wird kopiert.
// „Als Aufgabe“ öffnet das Formular „Neue Aufgabe“ von peBs Familienaufgaben vorausgefüllt über der Seite (ohne
// Familienaufgaben fehlt der Knopf). „Claude fragen“ schickt eine Frage samt Text des Eintrags an den peBs Assistenten
// (Dienst frage); dieselbe Claude-Aufgabe, die dort die Dokumente auswertet, beantwortet sie. Frage, Stand und Antwort
// stehen danach unter dem Eintrag (Websocket pebs_assistent/fragen) – die Antwort wieder mit Kopieren, Teilen, Als
// Aufgabe. Unter der letzten Antwort steht „Antworten“: Das Feld öffnet sich genau dort, die Antwort geht mit
// antwort_auf als weitere Frage zum selben Eintrag (Assistent ab 1.68.0). Mit erledigen = { domain, ziel, was } – nur
// bei Einträgen, die sich abhaken lassen, z. B. offenen Hinweisen – darf Claude den Eintrag abhaken, wenn die Frage
// sagt, dass er erledigt ist: Der Assistent ruft dann <domain>.eintrag_erledigt auf (ziel, auftrag, grund, antwort →
// ok, text, ziele); das Ergebnis steht unter der Antwort, mit „Rückgängig“ (Dienst auftrag, aktion erledigt_zurueck).
// Angelegte Aufgaben merkt sich peBs Familienaufgaben (ab 1.13.0, Feld „verweis“ = Schlüssel des Eintrags,
// Dienst verweise): Unter dem Eintrag steht dann auf jedem Gerät „Als Aufgabe angelegt: …“ mit Link, erledigte mit
// „erledigt“, gelöschte nicht mehr (bei älteren Fassungen nur auf dem Gerät, das sie angelegt hat).
// Karte: PebsWeitergeben.knoepfe(this, { id, titel, text, quelle, tags, aufgabe, notiz, kopieren, betreff, frist,
// geplant, fragen, dom }[, { klasse, kompakt }]) gibt die Leiste als HTML zurück – id = fester Schlüssel des Eintrags
// (sonst der Titel), quelle = Name der Integration, aufgabe = Titel der Aufgabe (sonst titel), notiz = Notiz der Aufgabe
// (sonst Titel, Text und Herkunft), kopieren = nur dieser Text beim Kopieren, frist bzw. geplant = Frist bzw. Termin der
// Aufgabe (JJJJ-MM-TT; vergangene Daten bleiben leer), fragen: false = ohne „Claude fragen“ (z. B. wo die Karte eigene
// Rückfragen hat), dom: true bzw. ein CSS-Selektor = den Text erst beim Tippen aus dem umgebenden Bereich lesen (was
// dort zu sehen ist, ohne Knöpfe und Eingabefelder) – für Abschnitte, deren Text sich schwer zusammensetzen lässt.
// Klicks und Eingaben fängt der Baustein selbst an this.shadowRoot ab, in der Erfassungsphase – so klappt ein
// umgebender Klick-Bereich nichts auf oder zu. PebsWeitergeben.text(...teile) setzt Zeilen ohne leere Teile zusammen.
class PebsWeitergeben {
  static knoepfe(karte, e, opt = {}) {
    if (!karte || !e || !(e.titel || e.text)) return "";
    const k = PebsWeitergeben.schluessel(e);
    PebsWeitergeben.ablegen(karte, k, e);
    PebsWeitergeben.binden(karte);
    if (!PebsWeitergeben.karten) PebsWeitergeben.karten = new Set();
    PebsWeitergeben.karten.add(karte);
    PebsWeitergeben.verweiseLaden(karte);
    const esc = PebsWeitergeben.esc;
    const knopf = (art, icon, text, hinweis) => `<button type="button" class="pebs-wg-knopf" data-pebs-wg="${art}" data-pebs-wg-k="${k}" title="${esc(hinweis)}"><ha-icon icon="${icon}"></ha-icon><span>${text}</span></button>`;
    const fragen = PebsWeitergeben.fragenDa(karte, e);
    if (fragen) PebsWeitergeben.fragenLaden(karte, e.quelle);
    const klassen = ["pebs-wg", opt.klasse || "", opt.kompakt ? "pebs-wg-kompakt" : ""].filter(Boolean).join(" ");
    return `<div class="${esc(klassen)}" data-pebs-wg-leiste="${k}">`
      + knopf("kopieren", "mdi:content-copy", "Kopieren", "Text in die Zwischenablage kopieren")
      + knopf("teilen", "mdi:share-variant", "Teilen", "An eine App senden, z. B. WhatsApp oder E-Mail")
      + (PebsWeitergeben.aufgabenDa(karte) ? knopf("aufgabe", "mdi:clipboard-plus-outline", "Als Aufgabe", "Als Aufgabe in peBs Familienaufgaben anlegen – das Formular öffnet sich vorausgefüllt") : "")
      + (fragen ? knopf("fragen", "mdi:chat-question-outline", "Claude fragen", "Frage zu diesem Eintrag an Claude – die Antwort erscheint hier") : "")
      + `<div class="pebs-wg-unten" data-pebs-wg-unten="${k}">${PebsWeitergeben.untenHtml(karte, k, e)}</div></div>`;
  }

  // Zeilen zusammensetzen: leere Teile fallen weg, Listen werden aufgelöst
  static text(...teile) {
    return teile.flat(3).map((t) => (t === null || t === undefined || t === false ? "" : String(t).trim())).filter(Boolean).join("\n");
  }

  static schluessel(e) {
    const s = `${e.quelle || ""}|${e.id || e.titel || e.text || ""}`;
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return `w${h.toString(36)}`;
  }

  static ablegen(karte, k, e) {
    if (!karte.__pebsWg) karte.__pebsWg = new Map();
    const m = karte.__pebsWg;
    m.delete(k);
    m.set(k, e);
    if (m.size > 800) [...m.keys()].slice(0, 400).forEach((alt) => m.delete(alt));
  }

  static binden(karte) {
    const w = karte.shadowRoot;
    if (!w || typeof w.addEventListener !== "function") return;
    if (!w.__pebsWgBlatt) {
      try {
        w.__pebsWgBlatt = new CSSStyleSheet();
        w.__pebsWgBlatt.replaceSync(PebsWeitergeben.STIL);
      } catch (x) {
        w.__pebsWgBlatt = "ohne"; // ältere Browser: ohne eigenen Stil
      }
    }
    // Setzt eine Karte ihre Stile später neu, den eigenen wieder dazunehmen
    if (w.__pebsWgBlatt !== "ohne" && Array.isArray(w.adoptedStyleSheets) && !w.adoptedStyleSheets.includes(w.__pebsWgBlatt)) {
      try {
        w.adoptedStyleSheets = [...w.adoptedStyleSheets, w.__pebsWgBlatt];
      } catch (x) {
        /* ohne eigenen Stil */
      }
    }
    if (w.__pebsWgAn) return;
    w.__pebsWgAn = true;
    w.addEventListener("click", (ev) => {
      const el = ev.target && ev.target.closest ? ev.target.closest("[data-pebs-wg]") : null;
      if (el) {
        ev.preventDefault();
        ev.stopPropagation();
        PebsWeitergeben.klick(karte, el);
      } else if (ev.target && ev.target.closest && ev.target.closest(".pebs-wg-form")) {
        ev.stopPropagation(); // Tipp ins Frage-Feld: nichts auf- oder zuklappen
      }
    }, true);
    // Eingaben im Frage-Feld merken (übersteht das Neuzeichnen der Karte) und nicht an die Karte weitergeben
    const eingabe = (ev) => {
      const el = ev.target;
      if (!el || !el.dataset || !el.dataset.pebsWgFeld) return;
      ev.stopPropagation();
      const f = karte.__pebsWgFrage;
      if (f) f[el.dataset.pebsWgFeld] = el.value;
      PebsWeitergeben.schreibmarke(karte, el);
    };
    w.addEventListener("input", eingabe, true);
    w.addEventListener("change", eingabe, true);
    w.addEventListener("keydown", (ev) => {
      if (ev.target && ev.target.dataset && ev.target.dataset.pebsWgFeld) ev.stopPropagation();
    }, true);
    ["focusin", "keyup", "pointerup"].forEach((art) => w.addEventListener(art, (ev) => PebsWeitergeben.schreibmarke(karte, ev.target), true));
    // Verlässt man das Frage-Feld selbst (es ist danach noch da), bleibt es beim Neuzeichnen unausgewählt
    w.addEventListener("focusout", (ev) => {
      const el = ev.target;
      if (!el || !el.dataset || el.dataset.pebsWgFeld !== "text") return;
      setTimeout(() => {
        const f = karte.__pebsWgFrage;
        if (f && el.isConnected && w.activeElement !== el) f.tippt = 0;
      }, 0);
    }, true);
    // Zeichnet die Karte neu, während im Frage-Feld getippt wird: Feld wieder auswählen, Schreibmarke an dieselbe Stelle
    if (!w.__pebsWgBeobachter && typeof MutationObserver === "function") {
      w.__pebsWgBeobachter = new MutationObserver(() => {
        const f = karte.__pebsWgFrage;
        if (!f || !f.tippt || Date.now() - f.tippt > 300000) return;
        const feld = w.querySelector(`[data-pebs-wg-unten="${f.k}"] textarea`);
        if (!feld || w.activeElement === feld || (w.activeElement && w.activeElement !== feld)) return;
        const pos = Math.min(typeof f.pos === "number" ? f.pos : feld.value.length, feld.value.length);
        try {
          feld.focus({ preventScroll: true }); // löst „focusin“ aus und würde die Stelle überschreiben – daher vorher gemerkt
          feld.setSelectionRange(pos, pos);
          f.pos = pos;
        } catch (x) {
          /* Feld nicht auswählbar */
        }
      });
      w.__pebsWgBeobachter.observe(w, { childList: true, subtree: true });
    }
  }

  // Merkt, dass im Frage-Feld getippt wird, und wo die Schreibmarke steht
  static schreibmarke(karte, el) {
    if (!el || !el.dataset || el.dataset.pebsWgFeld !== "text") return;
    const f = karte.__pebsWgFrage;
    if (!f) return;
    f.tippt = Date.now();
    if (typeof el.selectionStart === "number") f.pos = el.selectionStart;
  }

  static async klick(karte, el) {
    const art = el.dataset.pebsWg;
    if (art === "oeffnen") {
      PebsWeitergeben.navigieren(el.getAttribute("href"));
      return;
    }
    if (el.disabled) return;
    const k = el.dataset.pebsWgK;
    const e = karte.__pebsWg && karte.__pebsWg.get(k);
    if (art === "frage-weg") {
      await PebsWeitergeben.frageWeg(karte, el);
      return;
    }
    if (art === "erledigt-zurueck") {
      await PebsWeitergeben.erledigtZurueck(karte, el);
      return;
    }
    if (!e) return;
    if (e.dom) {
      e.text = PebsWeitergeben.bereichText(el, e);
      if (e.text.startsWith(`${e.titel}\n`)) e.text = e.text.slice(e.titel.length + 1);
    }
    if (art === "kopieren") {
      const ok = await PebsWeitergeben.kopieren(PebsWeitergeben.kopierText(e));
      PebsWeitergeben.meldung(karte, el, ok ? "Kopiert" : "Kopieren ging nicht", ok);
    } else if (art === "teilen") {
      await PebsWeitergeben.teilen(karte, el, e);
    } else if (art === "aufgabe") {
      await PebsWeitergeben.alsAufgabe(karte, el, e, k);
    } else if (art === "fragen") {
      PebsWeitergeben.fragenFormular(karte, k);
    } else if (art === "antworten") {
      PebsWeitergeben.fragenFormular(karte, k, el.dataset.pebsWgQ || "");
    } else if (art === "fragen-zu") {
      karte.__pebsWgFrage = null;
      PebsWeitergeben.aktualisieren(karte, k);
    } else if (art === "senden") {
      await PebsWeitergeben.fragenSenden(karte, el, e, k);
    }
  }

  // Sichtbarer Text des Bereichs um die Leiste (ohne Knöpfe, Felder, Symbole und Erklärungen)
  static bereichText(el, e) {
    const leiste = el && el.closest ? el.closest("[data-pebs-wg-leiste]") : null;
    if (!leiste) return e.text || "";
    const wurzel = (typeof e.dom === "string" && leiste.closest(e.dom)) || leiste.parentElement;
    return PebsWeitergeben.domText(wurzel);
  }

  static domText(wurzel) {
    if (!wurzel) return "";
    const BLOCK = /^(DIV|P|LI|TR|H[1-6]|SECTION|TABLE|THEAD|TBODY|UL|OL|DL|DT|DD|DETAILS|SUMMARY|FIGURE|ARTICLE|HEADER|FOOTER|BLOCKQUOTE|PRE|HA-CARD)$/;
    const WEG = /^(BUTTON|SELECT|OPTION|INPUT|TEXTAREA|SCRIPT|STYLE|SVG|HA-ICON|DATALIST|TEMPLATE|CANVAS|IMG)$/;
    // Anzeigeart laut Stil: Ausgeblendetes fällt weg; Kästchen in der Zeile (Chips, Marken) bekommen Abstand
    const anzeige = (n) => {
      try {
        return typeof getComputedStyle === "function" && n.isConnected ? getComputedStyle(n).display || "" : "";
      } catch (_) {
        return "";
      }
    };
    let aus = "";
    const gehe = (n) => {
      if (n.nodeType === 3) {
        aus += n.nodeValue.replace(/\s+/g, " ");
        return;
      }
      if (n.nodeType !== 1) return;
      const t = String(n.tagName).toUpperCase();
      const kl = n.classList;
      if (WEG.test(t) || (kl && (kl.contains("pebs-wg") || kl.contains("pebs-hilfe") || kl.contains("pebs-mk-zettel")))) return;
      if (t === "BR") {
        aus += "\n";
        return;
      }
      const d = n === wurzel ? "" : anzeige(n);
      if (d === "none") return;
      const block = BLOCK.test(t);
      const kaestchen = !block && d !== "" && d !== "inline" && d !== "contents" && !/^table-/.test(d);
      if (block) aus += "\n";
      else if (kaestchen) aus += " ";
      if (t === "DETAILS" && !n.open) {
        const kopf = [...n.children].find((c) => String(c.tagName).toUpperCase() === "SUMMARY");
        if (kopf) gehe(kopf);
        aus += "\n";
        return;
      }
      n.childNodes.forEach(gehe);
      if (t === "TH") aus += ": ";
      else if (t === "TD") aus += "  ";
      if (block) aus += "\n";
      else if (kaestchen) aus += " ";
    };
    gehe(wurzel);
    return aus.split("\n").map((z) => z.replace(/[ \t]+/g, " ").trim()).filter(Boolean).join("\n");
  }

  static kopierText(e) {
    if (e.kopieren !== undefined && e.kopieren !== null) return String(e.kopieren);
    return [e.titel, e.text].map((x) => String(x || "").trim()).filter(Boolean).join("\n\n");
  }

  static teilText(e) {
    const teile = [e.titel, e.text].map((x) => String(x || "").trim()).filter(Boolean);
    if (e.quelle) teile.push(`– aus ${e.quelle} (Home Assistant)`);
    return teile.join("\n\n");
  }

  static kuerzen(t, n) {
    const x = String(t || "").trim();
    return x.length <= n ? x : `${x.slice(0, n - 1).trimEnd()}…`;
  }

  // Zwischenablage – ohne HTTPS (lokale Adresse, VPN) gibt es navigator.clipboard nicht, dann über ein Textfeld
  static async kopieren(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (x) {
      /* weiter mit dem alten Weg */
    }
    const feld = document.createElement("textarea");
    feld.value = text;
    feld.setAttribute("readonly", "");
    feld.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;";
    document.body.appendChild(feld);
    feld.select();
    try {
      feld.setSelectionRange(0, text.length);
    } catch (x) {
      /* nicht überall nötig */
    }
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (x) {
      ok = false;
    }
    feld.remove();
    return ok;
  }

  // Android-App von Home Assistant (WebView mit der Schnittstelle „externalApp“)
  static androidApp() {
    const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
    return !!window.externalApp || (/Android/i.test(ua) && /Home ?Assistant\//i.test(ua));
  }

  // Die WebView der Android-App kennt navigator.share nicht – dort öffnet ein intent:-Link die Auswahl „Teilen mit …“
  static async teilen(karte, el, e) {
    const titel = e.betreff || e.titel || "";
    const text = PebsWeitergeben.teilText(e);
    if (PebsWeitergeben.androidApp()) {
      const k = encodeURIComponent;
      window.location.href = `intent:#Intent;action=android.intent.action.SEND;type=text/plain;S.android.intent.extra.SUBJECT=${k(titel)};S.android.intent.extra.TEXT=${k(text)};end`;
      return;
    }
    if (navigator.share) {
      try {
        await navigator.share({ title: titel, text });
        return;
      } catch (err) {
        if (err && err.name === "AbortError") return; // Auswahl geschlossen
      }
    }
    const ok = await PebsWeitergeben.kopieren(text);
    PebsWeitergeben.meldung(karte, el, ok ? "Kopiert – in der App einfügen" : "Teilen geht hier nicht", ok);
  }

  static aufgabenDa(karte) {
    const h = karte && karte._hass;
    return !!((h && h.services && h.services.familienaufgaben)
      || (typeof customElements !== "undefined" && customElements.get(PebsWeitergeben.FA_KARTE)));
  }

  // Sprunglink zur Aufgabe auf der Seite mit der Karte von peBs Familienaufgaben (Option „Link“ der Integration)
  static faLink(hass, id) {
    const st = (hass && hass.states) || {};
    let s = st["sensor.familienaufgaben"];
    if (!s) {
      const n = Object.keys(st).find((x) => x.startsWith("sensor.familienaufgaben") && "in_planung" in ((st[x] && st[x].attributes) || {}));
      s = n ? st[n] : null;
    }
    const basis = (s && s.attributes && s.attributes.link) || "/familienaufgaben";
    return `${basis}${basis.includes("?") ? "&" : "?"}aufgabe=${encodeURIComponent(id)}`;
  }

  // Formular von peBs Familienaufgaben vorausgefüllt über dieser Seite (ab Familienaufgaben 1.10.0); ältere Fassungen
  // legen nach Rückfrage direkt an. Abbrechen, Schließen oder die Zurück-Taste legen nichts an.
  static async alsAufgabe(karte, el, e, k) {
    const hass = karte._hass;
    const vorlage = {
      titel: PebsWeitergeben.kuerzen(String(e.aufgabe || e.titel || e.text || "").replace(/\s+/g, " "), 120),
      notiz: PebsWeitergeben.kuerzen(e.notiz || PebsWeitergeben.teilText(e), 5000),
      tags: Array.isArray(e.tags) ? e.tags : e.tags ? [e.tags] : [],
      quelle: e.quelle || "",
      verweis: k,
    };
    const tag = (x) => (/^\d{4}-\d{2}-\d{2}$/.test(String(x || "")) ? String(x) : "");
    if (tag(e.frist)) vorlage.frist = tag(e.frist);
    if (tag(e.geplant)) vorlage.geplant = tag(e.geplant);
    const K = typeof customElements !== "undefined" ? customElements.get(PebsWeitergeben.FA_KARTE) : null;
    let r = null;
    el.disabled = true;
    try {
      if (K && typeof K.neueAufgabe === "function") {
        r = await K.neueAufgabe(hass, vorlage); // null = abgebrochen
      } else if (hass && hass.services && hass.services.familienaufgaben && hass.services.familienaufgaben.speichern) {
        // eslint-disable-next-line no-alert
        if (!confirm(`Aufgabe „${vorlage.titel}“ in peBs Familienaufgaben anlegen?`)) return;
        const aufgabe = { titel: vorlage.titel, notiz: vorlage.notiz, tags: vorlage.tags, verweis: k };
        if (vorlage.frist && vorlage.frist >= PebsWeitergeben.heute()) aufgabe.frist = vorlage.frist;
        if (vorlage.geplant && vorlage.geplant >= PebsWeitergeben.heute()) aufgabe.geplant = vorlage.geplant;
        const w = await hass.callWS({ type: "call_service", domain: "familienaufgaben", service: "speichern", service_data: { aufgabe }, return_response: true });
        const a = (w && w.response) || {};
        if (!a.ok || !a.aufgabe) throw new Error(a.fehler || "Speichern ging nicht.");
        r = { id: a.aufgabe.id, titel: a.aufgabe.titel };
        PebsWeitergeben.meldung(karte, el, "Aufgabe angelegt", true);
      } else {
        PebsWeitergeben.meldung(karte, el, "peBs Familienaufgaben fehlt", false);
      }
    } catch (err) {
      PebsWeitergeben.meldung(karte, el, `Ging nicht: ${(err && err.message) || err}`, false);
    } finally {
      el.disabled = false;
    }
    if (r && r.id) {
      const mitVerweis = !!(hass && hass.services && hass.services.familienaufgaben && hass.services.familienaufgaben.verweise);
      PebsWeitergeben.merken(k, { id: r.id, titel: r.titel || vorlage.titel, link: r.link || PebsWeitergeben.faLink(hass, r.id), verweis: mitVerweis });
      PebsWeitergeben.aktualisieren(karte, k);
      PebsWeitergeben.verweiseLaden(karte, true);
    }
  }

  static heute() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  // Angelegte Aufgaben aus peBs Familienaufgaben (ab 1.13.0): Verweis → { id, titel, status, link } – für alle Karten
  // der Seite zusammen, höchstens einmal je Minute (sofort = nach dem Anlegen); ohne den Dienst bleibt es beim Gerät
  static async verweiseLaden(karte, sofort = false) {
    const hass = karte && karte._hass;
    if (!hass || !hass.services || !hass.services.familienaufgaben || !hass.services.familienaufgaben.verweise) return;
    if (typeof hass.callWS !== "function") return;
    const s = PebsWeitergeben.server || (PebsWeitergeben.server = { zeit: 0, laeuft: null, liste: null });
    if (s.laeuft) {
      if (!sofort) return;
      await s.laeuft;
    }
    if (!sofort && Date.now() - s.zeit < 60000) return;
    const start = Date.now();
    s.zeit = start;
    s.laeuft = (async () => {
      try {
        const w = await hass.callWS({ type: "call_service", domain: "familienaufgaben", service: "verweise", service_data: {}, return_response: true });
        const v = w && w.response && w.response.verweise;
        if (v && typeof v === "object") {
          s.liste = v;
          s.stand = start;
        }
      } catch (x) {
        /* ohne Liste: nur, was dieses Gerät sich gemerkt hat */
      }
    })();
    await s.laeuft;
    s.laeuft = null;
    for (const kk of [...(PebsWeitergeben.karten || [])]) {
      if (!kk.isConnected) PebsWeitergeben.karten.delete(kk);
      else if (kk.shadowRoot && typeof kk.shadowRoot.querySelectorAll === "function") {
        kk.shadowRoot.querySelectorAll("[data-pebs-wg-unten]").forEach((u) => PebsWeitergeben.angelegtZeigen(kk, u.dataset.pebsWgUnten));
      }
    }
  }

  // Aufgabe zu einem Eintrag: aus peBs Familienaufgaben (jedes Gerät), sonst was sich dieses Gerät gemerkt hat
  static angelegt(k) {
    const liste = PebsWeitergeben.server && PebsWeitergeben.server.liste;
    const a = liste && liste[k];
    if (a && a.id) return { id: a.id, titel: a.titel, link: a.link, erledigt: a.status === "erledigt" };
    const g = PebsWeitergeben.gemerkt()[k] || null;
    // mit Verweis angelegt, laut der Liste (geholt nach dem Anlegen) aber nicht mehr da: inzwischen gelöscht
    if (g && (g.verweis || g.server) && liste && (PebsWeitergeben.server.stand || 0) > (g.zeit || 0)) return null;
    return g;
  }

  static angelegtHtml(k) {
    const a = PebsWeitergeben.angelegt(k);
    if (!a || !a.link) return "";
    const esc = PebsWeitergeben.esc;
    return `<span class="pebs-wg-angelegt"><ha-icon icon="mdi:clipboard-check-outline"></ha-icon><span>Als Aufgabe angelegt: <a href="${esc(a.link)}" data-pebs-wg="oeffnen" title="In peBs Familienaufgaben öffnen">${esc(a.titel || "öffnen")}</a>${a.erledigt ? " · erledigt" : ""}</span></span>`;
  }

  // Nur den Hinweis „Als Aufgabe angelegt“ unter einer Leiste erneuern (das Frage-Feld bleibt, wie es ist)
  static angelegtZeigen(karte, k) {
    const w = karte.shadowRoot;
    if (!w || typeof w.querySelectorAll !== "function") return;
    const neu = PebsWeitergeben.angelegtHtml(k);
    w.querySelectorAll(`[data-pebs-wg-unten="${k}"]`).forEach((u) => {
      const alt = u.querySelector(".pebs-wg-angelegt");
      if ((alt ? alt.outerHTML : "") === neu) return;
      if (alt) alt.remove();
      if (neu) u.insertAdjacentHTML("afterbegin", neu);
    });
  }

  // Angelegte Aufgaben je Eintrag auf diesem Gerät (Browser bzw. App) – peBs Familienaufgaben gleicht den Speicher ab,
  // daher nach 20 Sekunden neu lesen
  static gemerkt() {
    if (!PebsWeitergeben.liste || Date.now() - (PebsWeitergeben.listeZeit || 0) > 20000) {
      PebsWeitergeben.listeZeit = Date.now();
      let d = {};
      try {
        d = JSON.parse(window.localStorage.getItem(PebsWeitergeben.SPEICHER) || "{}") || {};
      } catch (x) {
        d = {};
      }
      PebsWeitergeben.liste = d && typeof d === "object" ? d : {};
    }
    return PebsWeitergeben.liste;
  }

  static merken(k, a) {
    PebsWeitergeben.liste = null; // andere Karten haben vielleicht inzwischen etwas gemerkt
    const d = PebsWeitergeben.gemerkt();
    d[k] = { ...a, zeit: Date.now() };
    const alle = Object.entries(d);
    if (alle.length > 300) alle.sort((x, y) => (x[1].zeit || 0) - (y[1].zeit || 0)).slice(0, alle.length - 300).forEach(([n]) => delete d[n]);
    try {
      window.localStorage.setItem(PebsWeitergeben.SPEICHER, JSON.stringify(d));
    } catch (x) {
      /* ohne Speicher nur bis zum Neuladen */
    }
  }

  // Unter den Knöpfen: angelegte Aufgabe, Hinweis nach dem Senden, Frage-Feld, Fragen mit Antworten
  static untenHtml(karte, k, e) {
    const esc = PebsWeitergeben.esc;
    let html = PebsWeitergeben.angelegtHtml(k);
    if (!e || e.fragen === false) return html;
    const h = PebsWeitergeben.hinweise.get(k);
    if (h && Date.now() - h.zeit < 120000) html += `<div class="pebs-wg-klein">${esc(h.text)}</div>`;
    const f = karte.__pebsWgFrage;
    if (f && f.k === k && !f.auf) html += PebsWeitergeben.formularHtml(f, k, e); // „Antworten“: unter der Antwort
    return html + PebsWeitergeben.fragenHtml(karte, k, e);
  }

  // Nach einer Änderung nur die Teile unter den Knöpfen neu zeichnen (die Karte selbst bleibt, wie sie ist)
  static aktualisieren(karte, k) {
    const w = karte.shadowRoot;
    if (!w || typeof w.querySelectorAll !== "function") return;
    const e = karte.__pebsWg && karte.__pebsWg.get(k);
    w.querySelectorAll(`[data-pebs-wg-unten="${k}"]`).forEach((u) => {
      u.innerHTML = PebsWeitergeben.untenHtml(karte, k, e);
    });
  }

  // ---- Claude fragen (über den peBs Assistenten)

  static fragenDa(karte, e) {
    if (!e || e.fragen === false || !e.quelle) return false;
    const h = karte && karte._hass;
    if (!(h && h.services && h.services.pebs_assistent && h.services.pebs_assistent.frage)) return false;
    const c = PebsWeitergeben.fragenCache.get(e.quelle);
    return !(c && c.darf === false);
  }

  static fragenLaden(karte, herkunft, jetzt = false) {
    const hass = karte && karte._hass;
    if (!hass || typeof hass.callWS !== "function") return Promise.resolve();
    let c = PebsWeitergeben.fragenCache.get(herkunft);
    if (!c) {
      c = { zeit: 0, liste: [], darf: true, laedt: null, karten: new Set() };
      PebsWeitergeben.fragenCache.set(herkunft, c);
    }
    c.karten.add(karte);
    if (c.laedt) return c.laedt;
    if (!jetzt && Date.now() - c.zeit < 120000) return Promise.resolve();
    c.laedt = hass.callWS({ type: "pebs_assistent/fragen", herkunft }).then((r) => {
      c.liste = (r && r.fragen) || [];
      c.sofort = !!(r && r.sofort);
      c.naechster = (r && r.naechster_lauf) || "";
      c.darf = true;
    }).catch((err) => {
      if (err && (err.code === "unauthorized" || /unauthori/i.test(String(err.message || err.code || "")))) c.darf = false;
    }).finally(() => {
      c.zeit = Date.now();
      c.laedt = null;
      [...c.karten].forEach((kt) => {
        if (kt.isConnected === false) {
          c.karten.delete(kt);
          return;
        }
        (kt.__pebsWg ? [...kt.__pebsWg.entries()] : []).forEach(([k, e]) => {
          if (e.quelle === herkunft) PebsWeitergeben.aktualisieren(kt, k);
        });
      });
      // Offene Fragen: in einer Minute wieder nachsehen
      clearTimeout(c.uhr);
      if (c.karten.size && c.liste.some((f) => (f.auftraege || []).some((x) => PebsWeitergeben.OFFEN.includes(x.status)))) {
        c.uhr = setTimeout(() => {
          const kt = [...c.karten].find((x) => x.isConnected !== false);
          if (kt) PebsWeitergeben.fragenLaden(kt, herkunft, true);
        }, 60000);
      }
    });
    return c.laedt;
  }

  // auf = Kennung der Antwort von Claude, auf die man antwortet („Antworten“) – das Feld steht dann unter ihr
  static fragenFormular(karte, k, auf = "") {
    const alt = karte.__pebsWgFrage;
    karte.__pebsWgFrage = alt && alt.k === k && (alt.auf || "") === auf ? null : { k, text: "", wann: "sofort", auf };
    if (alt && alt.k !== k) PebsWeitergeben.aktualisieren(karte, alt.k);
    PebsWeitergeben.aktualisieren(karte, k);
    if (karte.__pebsWgFrage) {
      const feld = karte.shadowRoot && karte.shadowRoot.querySelector(`[data-pebs-wg-unten="${k}"] textarea`);
      if (feld) feld.focus();
    }
  }

  static formularHtml(f, k, e) {
    const esc = PebsWeitergeben.esc;
    const c = PebsWeitergeben.fragenCache.get(e.quelle) || {};
    const optionen = [["sofort", c.sofort === false ? "Sofort (ohne Token: beim nächsten Lauf)" : "Sofort"], ["stunden:1", "In 1 Stunde"],
      ["stunden:3", "In 3 Stunden"], ["morgen", "Morgen früh"], ["lauf", "Mit dem nächsten Lauf"]];
    const platz = f.auf ? "Deine Antwort – z. B. „Passt so, ist für mich in Ordnung“"
      : "Frage an Claude zu diesem Eintrag – z. B. „Was ist das?“ oder „Was soll ich tun?“";
    const abhaken = e.erledigen ? " Schreibst du, dass die Sache für dich erledigt oder in Ordnung ist, hakt Claude den Eintrag selbst ab – mit „Rückgängig“ darunter." : "";
    return `<div class="pebs-wg-form${f.auf ? " pebs-wg-antwort" : ""}"><textarea data-pebs-wg-feld="text" rows="2" placeholder="${esc(platz)}">${esc(f.text || "")}</textarea>`
      + `<div class="pebs-wg-zeile"><select data-pebs-wg-feld="wann">${optionen.map(([w, t]) => `<option value="${w}"${w === f.wann ? " selected" : ""}>${esc(t)}</option>`).join("")}</select>`
      + `<button type="button" class="pebs-wg-knopf" data-pebs-wg="senden" data-pebs-wg-k="${k}"><ha-icon icon="mdi:send"></ha-icon><span>Senden</span></button>`
      + `<button type="button" class="pebs-wg-knopf pebs-wg-leise" data-pebs-wg="fragen-zu" data-pebs-wg-k="${k}"><span>Abbrechen</span></button></div>`
      + `<div class="pebs-wg-klein">${f.auf ? "Claude sieht dazu seine Antwort darüber und den Text dieses Eintrags." : "Claude bekommt dazu den Text dieses Eintrags (wie bei „Kopieren“) und kann in peBs Kontoauszüge und Paperless nachsehen – nur lesend."}${abhaken} Beantwortet wird über die Claude-Aufgabe des peBs Assistenten.</div></div>`;
  }

  static async fragenSenden(karte, el, e, k) {
    const f = karte.__pebsWgFrage || {};
    const feld = karte.shadowRoot && karte.shadowRoot.querySelector(`[data-pebs-wg-unten="${k}"] textarea`);
    const text = String((feld && feld.value) || f.text || "").trim();
    if (!text) {
      PebsWeitergeben.meldung(karte, el, "Bitte eine Frage eingeben", false);
      return;
    }
    const [wann, stunden] = String(f.wann || "sofort").split(":");
    if (e.dom) e.text = PebsWeitergeben.bereichText(el, e);
    el.disabled = true;
    try {
      const r = await karte._hass.callWS({
        type: "call_service", domain: "pebs_assistent", service: "frage", return_response: true,
        service_data: {
          herkunft: e.quelle, schluessel: k, titel: PebsWeitergeben.kuerzen(e.titel || "", 160),
          kontext: PebsWeitergeben.kuerzen([e.titel, e.text].filter(Boolean).join("\n\n"), 4000), text, wann,
          ...(stunden ? { stunden: Number(stunden) } : {}), pfad: `${window.location.pathname}${window.location.search}`.slice(0, 300),
          ...(f.auf ? { antwort_auf: f.auf } : {}), ...(e.erledigen ? { erledigen: e.erledigen } : {}),
          ...(PebsWeitergeben.reiterVon(karte) ? { reiter: PebsWeitergeben.reiterVon(karte) } : {}),
        },
      });
      const a = (r && r.response) || {};
      if (!a.ok) throw new Error(a.fehler || "Senden ging nicht.");
      karte.__pebsWgFrage = null;
      PebsWeitergeben.hinweise.set(k, { text: a.hinweis || "Gesendet.", zeit: Date.now() });
      PebsWeitergeben.aktualisieren(karte, k);
      await PebsWeitergeben.fragenLaden(karte, e.quelle, true);
    } catch (err) {
      PebsWeitergeben.meldung(karte, el, `Ging nicht: ${(err && err.message) || err}`, false);
    } finally {
      el.disabled = false;
    }
  }

  // ---- Fragen an Claude zählen (orange Zahl am Eintrag, am Bereich und am Reiter)

  static reiterVon(karte) {
    try {
      const r = karte && typeof karte.pebsReiter === "function" ? karte.pebsReiter() : "";
      const t = String(r || "").trim();
      return /^[^\s<>"'`\\/?#&]{1,40}$/.test(t) ? t : "";
    } catch (x) {
      return "";
    }
  }

  static claudeWerte(karte) {
    const h = karte && karte._hass;
    const st = h && h.states && h.states[PebsWeitergeben.CLAUDE_SENSOR];
    return (st && st.attributes) || {};
  }

  static claudeOffen(karte, ...eintraege) {
    const s = PebsWeitergeben.claudeWerte(karte).claude_schluessel;
    if (!s || typeof s !== "object") return 0;
    return eintraege.flat(4).filter(Boolean).reduce((n, e) => {
      const k = typeof e === "string" ? e : PebsWeitergeben.schluessel(e);
      return n + (Number(s[k]) || 0);
    }, 0);
  }

  static claudeAnzahl(karte, quelle, ...ids) {
    return PebsWeitergeben.claudeOffen(karte, ids.flat(4).filter((id) => id !== undefined && id !== null && id !== "").map((id) => ({ id: String(id), quelle })));
  }

  static claudeJeReiter(karte, quelle, reiter = [], rest = reiter[0]) {
    const r = PebsWeitergeben.claudeWerte(karte).claude_reiter;
    const q = r && typeof r === "object" && r[quelle] && typeof r[quelle] === "object" ? r[quelle] : {};
    const aus = {};
    reiter.forEach((x) => { aus[x] = 0; });
    Object.entries(q).forEach(([x, n]) => {
      const ziel = Object.prototype.hasOwnProperty.call(aus, x) ? x : rest;
      if (ziel !== undefined) aus[ziel] = (aus[ziel] || 0) + (Number(n) || 0);
    });
    return aus;
  }

  static claudeReiter(karte, quelle, reiter) {
    const r = PebsWeitergeben.claudeWerte(karte).claude_reiter;
    const q = r && typeof r === "object" ? r[quelle] : null;
    if (!q || typeof q !== "object") return 0;
    if (reiter === undefined || reiter === null) return Object.values(q).reduce((n, x) => n + (Number(x) || 0), 0);
    return Number(q[String(reiter)]) || 0;
  }

  static claudeZahl(karte, n, opt = {}) {
    const z = Number(n) || 0;
    if (z <= 0) return "";
    if (karte) PebsWeitergeben.binden(karte);
    const titel = opt.titel || `${z === 1 ? "1 Frage" : `${z} Fragen`} an Claude – offen oder die Antwort noch nicht gesehen`;
    return `<span class="pebs-claude-zahl" title="${PebsWeitergeben.esc(titel)}"><ha-icon icon="mdi:chat-question-outline"></ha-icon>${z > 99 ? "99+" : z}</span>`;
  }

  static claudeNeu(karte, hass) {
    const st = hass && hass.states && hass.states[PebsWeitergeben.CLAUDE_SENSOR];
    if (!karte || karte.__pebsClaudeObj === st) return false;
    karte.__pebsClaudeObj = st;
    const a = (st && st.attributes) || {};
    const stand = JSON.stringify([a.claude_schluessel || null, a.claude_reiter || null]);
    const erst = karte.__pebsClaudeStand === undefined;
    if (karte.__pebsClaudeStand === stand) return false;
    karte.__pebsClaudeStand = stand;
    return !erst;
  }

  static zeitText(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const heute = new Date();
    const uhr = d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
    if (d.toDateString() === heute.toDateString()) return `heute ${uhr}`;
    const morgen = new Date(heute.getTime() + 86400000);
    if (d.toDateString() === morgen.toDateString()) return `morgen ${uhr}`;
    return `${d.toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit" })} ${uhr}`;
  }

  static fragenHtml(karte, k, e) {
    const c = PebsWeitergeben.fragenCache.get(e.quelle);
    const f = c && (c.liste || []).find((x) => x.schluessel === k);
    if (!f || !(f.auftraege || []).length) return "";
    const esc = PebsWeitergeben.esc;
    const zt = PebsWeitergeben.zeitText;
    const lauf = `beim nächsten Lauf${c.naechster ? ` (${zt(c.naechster)})` : ""}`;
    const liste = f.auftraege.slice(-5);
    const offenesFeld = karte.__pebsWgFrage && karte.__pebsWgFrage.k === k ? karte.__pebsWgFrage : null;
    return liste.map((x, i) => {
      const stand = {
        geplant: `geplant für ${zt(x.faellig)}`,
        faellig: x.wann === "lauf" || !c.sofort ? `kommt ${lauf} dran` : "Claude wird gestartet …",
        laeuft: `Claude arbeitet daran${x.gestartet ? ` (seit ${zt(x.gestartet)})` : ""}`,
        beantwortet: `beantwortet ${zt(x.beantwortet)}`,
        abgebrochen: "abgebrochen",
        fehler: x.fehler || "nicht beantwortet",
      }[x.status] || x.status;
      const neu = x.status === "beantwortet" && (!x.gelesen || PebsWeitergeben.neuGezeigt.has(x.id));
      if (x.status === "beantwortet" && !x.gelesen && !PebsWeitergeben.neuGezeigt.has(x.id)) {
        PebsWeitergeben.neuGezeigt.add(x.id);
        karte._hass.callWS({ type: "call_service", domain: "pebs_assistent", service: "auftrag", service_data: { aktion: "gelesen", auftrag: x.id } }).catch(() => {});
      }
      const offen = PebsWeitergeben.OFFEN.includes(x.status);
      let html = `<div class="pebs-wg-auftrag${neu ? " pebs-wg-neu" : ""}"><div class="pebs-wg-q"><ha-icon icon="mdi:account-question-outline"></ha-icon><div><div class="pebs-wg-text">${esc(x.text)}</div><div class="pebs-wg-klein">${esc(stand)}${neu ? " · <b>neu</b>" : ""}</div></div></div>`;
      if (x.antwort) {
        const quellen = (x.quellen || []).map((q) => q.titel || (q.paperless_id ? `Paperless #${q.paperless_id}` : "")).filter(Boolean);
        const wg = PebsWeitergeben.knoepfe(karte, {
          id: `antwort:${x.id}`, titel: `Antwort von Claude: ${e.titel || ""}`, fragen: false, quelle: e.quelle, tags: e.tags,
          aufgabe: `${e.titel || ""}: ${String(x.text || "").split("\n")[0]}`, kopieren: x.antwort,
          text: [`Frage (${zt(x.erstellt)}):\n${x.text}`, `Antwort von Claude (${zt(x.beantwortet)}):\n${x.antwort}`, x.erledigt && x.erledigt.ok && !x.erledigt.zurueck ? `Von Claude abgehakt: ${x.erledigt.text}` : "", quellen.length ? `Quellen:\n${quellen.map((q) => `• ${q}`).join("\n")}` : "", `Zum Eintrag:\n${e.text || ""}`].filter(Boolean).join("\n\n"),
        }, { kompakt: true });
        html += `<div class="pebs-wg-a"><ha-icon icon="mdi:robot-outline"></ha-icon><div><div class="pebs-wg-text">${esc(x.antwort)}</div>${quellen.length ? `<div class="pebs-wg-klein">Quellen: ${esc(quellen.join(" · "))}</div>` : ""}${PebsWeitergeben.erledigtHtml(k, x)}${wg}</div></div>`;
      }
      // „Antworten“ nur unter der letzten Antwort – das Feld öffnet sich direkt darunter
      const antworten = i === liste.length - 1 && x.status === "beantwortet" ? `<button type="button" class="pebs-wg-knopf" data-pebs-wg="antworten" data-pebs-wg-k="${k}" data-pebs-wg-q="${esc(x.id)}" title="Claude auf diese Antwort antworten – direkt hier"><ha-icon icon="mdi:reply-outline"></ha-icon><span>Antworten</span></button>` : "";
      html += `<div class="pebs-wg-zeile">${antworten}<button type="button" class="pebs-wg-knopf pebs-wg-leise" data-pebs-wg="frage-weg" data-pebs-wg-k="${k}" data-pebs-wg-q="${esc(x.id)}" data-pebs-wg-aktion="${offen ? "abbrechen" : "entfernen"}"><span>${offen ? "Abbrechen" : "Entfernen"}</span></button></div>`;
      if (offenesFeld && offenesFeld.auf === x.id) html += PebsWeitergeben.formularHtml(offenesFeld, k, e);
      return `${html}</div>`;
    }).join("");
  }

  static async frageWeg(karte, el) {
    const k = el.dataset.pebsWgK;
    const e = karte.__pebsWg && karte.__pebsWg.get(k);
    el.disabled = true;
    try {
      await karte._hass.callWS({ type: "call_service", domain: "pebs_assistent", service: "auftrag", return_response: true, service_data: { aktion: el.dataset.pebsWgAktion, auftrag: el.dataset.pebsWgQ } });
    } catch (err) {
      PebsWeitergeben.meldung(karte, el, `Ging nicht: ${(err && err.message) || err}`, false);
    }
    if (e) await PebsWeitergeben.fragenLaden(karte, e.quelle, true);
  }

  // Ab Assistent 1.68.0: Claude hat den Eintrag abgehakt (bzw. es ging nicht, bzw. es ist zurückgenommen)
  static erledigtHtml(k, x) {
    const r = x && x.erledigt;
    if (!r || !r.text) return "";
    const esc = PebsWeitergeben.esc;
    const zt = PebsWeitergeben.zeitText;
    if (r.zurueck) return `<div class="pebs-wg-erl pebs-wg-erl-zurueck"><ha-icon icon="mdi:undo-variant"></ha-icon><span>${esc(r.zurueck_text || "Abhaken zurückgenommen")} · ${esc(zt(r.zurueck))}</span></div>`;
    if (!r.ok) return `<div class="pebs-wg-erl pebs-wg-erl-fehler"><ha-icon icon="mdi:alert-circle-outline"></ha-icon><span>Nicht abgehakt: ${esc(r.text)}</span></div>`;
    return `<div class="pebs-wg-erl"><ha-icon icon="mdi:check-circle-outline"></ha-icon><span>${esc(String(r.text).replace(/\.\s*$/, ""))} – von Claude${r.zeit ? `, ${esc(zt(r.zeit))}` : ""}</span>`
      + `<button type="button" class="pebs-wg-knopf pebs-wg-leise" data-pebs-wg="erledigt-zurueck" data-pebs-wg-k="${k}" data-pebs-wg-q="${esc(x.id)}" title="Den Eintrag wieder öffnen"><ha-icon icon="mdi:undo-variant"></ha-icon><span>Rückgängig</span></button></div>`;
  }

  static async erledigtZurueck(karte, el) {
    const k = el.dataset.pebsWgK;
    const e = karte.__pebsWg && karte.__pebsWg.get(k);
    el.disabled = true;
    try {
      const r = await karte._hass.callWS({ type: "call_service", domain: "pebs_assistent", service: "auftrag", return_response: true, service_data: { aktion: "erledigt_zurueck", auftrag: el.dataset.pebsWgQ } });
      const a = (r && r.response) || {};
      if (!a.ok) throw new Error(a.fehler || "Zurücknehmen ging nicht.");
      PebsWeitergeben.hinweise.set(k, { text: a.text || "Zurückgenommen.", zeit: Date.now() });
    } catch (err) {
      PebsWeitergeben.meldung(karte, el, `Ging nicht: ${(err && err.message) || err}`, false);
    } finally {
      el.disabled = false;
    }
    if (e) await PebsWeitergeben.fragenLaden(karte, e.quelle, true);
  }

  // Kurze Rückmeldung am Knopf (ist er inzwischen neu gezeichnet, am neuen)
  static meldung(karte, el, text, ok = true) {
    const w = karte.shadowRoot;
    if (el && !el.isConnected && w && typeof w.querySelector === "function") {
      el = w.querySelector(`[data-pebs-wg="${el.dataset.pebsWg}"][data-pebs-wg-k="${el.dataset.pebsWgK}"]`) || el;
    }
    if (!el || !el.isConnected) return;
    if (el.__pebsWgVorher === undefined) el.__pebsWgVorher = el.innerHTML;
    el.innerHTML = `<ha-icon icon="${ok ? "mdi:check" : "mdi:alert-circle-outline"}"></ha-icon><span>${PebsWeitergeben.esc(text)}</span>`;
    el.classList.toggle("pebs-wg-ok", !!ok);
    el.classList.toggle("pebs-wg-fehler", !ok);
    clearTimeout(el.__pebsWgUhr);
    el.__pebsWgUhr = setTimeout(() => {
      el.innerHTML = el.__pebsWgVorher;
      el.__pebsWgVorher = undefined;
      el.classList.remove("pebs-wg-ok", "pebs-wg-fehler");
    }, 2500);
  }

  static navigieren(pfad) {
    if (!pfad) return;
    if (/^https?:/i.test(pfad)) {
      window.open(pfad, "_blank", "noopener");
      return;
    }
    window.history.pushState(null, "", pfad);
    window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
  }

  static esc(s) {
    return String(s === null || s === undefined ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
}
PebsWeitergeben.FA_KARTE = "familienaufgaben-karte";
PebsWeitergeben.SPEICHER = "pebs-weitergeben-aufgaben";
PebsWeitergeben.OFFEN = ["geplant", "faellig", "laeuft"];
PebsWeitergeben.liste = null;
PebsWeitergeben.fragenCache = new Map(); // Herkunft → { zeit, liste, darf, sofort, naechster, laedt, karten, uhr }
PebsWeitergeben.hinweise = new Map(); // Schlüssel → Hinweis nach dem Senden
PebsWeitergeben.neuGezeigt = new Set(); // Antworten, die beim Zeigen neu waren (bleiben bis zum Neuladen markiert)
PebsWeitergeben.CLAUDE_SENSOR = "sensor.pebs_assistent_in_arbeit"; // Zahlen der Fragen an Claude (Assistent ab 1.97.0)
PebsWeitergeben.STIL = `.pebs-claude-zahl { display:inline-flex; align-items:center; justify-content:center; gap:2px; box-sizing:border-box;
    min-width:20px; height:20px; padding:0 6px 0 4px; margin-inline-start:6px; border-radius:10px; font-size:12px; font-weight:600; line-height:1;
    letter-spacing:0; vertical-align:middle; flex:none; white-space:nowrap; background:var(--accent-color, #ff9800); color:var(--text-accent-color, #fff); }
  .pebs-claude-zahl ha-icon { --mdc-icon-size:13px; width:13px; height:13px; display:inline-flex; flex:none; margin:0; color:inherit; }
  .pebs-wg { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin:8px 0 2px; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf { all:unset; box-sizing:border-box; display:inline-flex; align-items:center; gap:5px; min-height:30px;
    padding:4px 12px; margin:0; border-radius:16px; border:1px solid var(--divider-color, #ddd); font:inherit; font-size:.85rem; line-height:1.2;
    white-space:nowrap; color:var(--primary-color, #03a9f4); background:transparent; cursor:pointer; -webkit-user-select:none; user-select:none; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf ha-icon { --mdc-icon-size:18px; width:18px; height:18px; display:inline-flex; flex:none; margin:0; color:inherit; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf:hover { background:rgba(var(--rgb-primary-color, 3, 169, 244), .08); }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf:focus-visible { outline:2px solid var(--primary-color, #03a9f4); outline-offset:1px; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf[disabled] { opacity:.55; cursor:progress; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf.pebs-wg-ok { color:var(--success-color, #43a047); border-color:currentColor; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf.pebs-wg-fehler { color:var(--error-color, #db4437); border-color:currentColor; white-space:normal; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf.pebs-wg-leise { color:var(--secondary-text-color, #727272); }
  .pebs-wg.pebs-wg-kompakt { margin:6px 0 0; gap:4px; }
  .pebs-wg.pebs-wg-kompakt .pebs-wg-knopf.pebs-wg-knopf { min-height:26px; padding:2px 9px; font-size:.78rem; }
  .pebs-wg.pebs-wg-kompakt .pebs-wg-knopf.pebs-wg-knopf ha-icon { --mdc-icon-size:16px; width:16px; height:16px; }
  .pebs-wg .pebs-wg-unten { flex-basis:100%; min-width:0; display:flex; flex-direction:column; gap:6px; }
  .pebs-wg .pebs-wg-unten:empty { display:none; }
  .pebs-wg .pebs-wg-angelegt { display:flex; align-items:center; gap:6px; font-size:.82rem; color:var(--secondary-text-color, #727272); }
  .pebs-wg .pebs-wg-angelegt ha-icon { --mdc-icon-size:16px; width:16px; height:16px; display:inline-flex; flex:none; margin:0; color:var(--success-color, #43a047); }
  .pebs-wg .pebs-wg-angelegt a { color:var(--primary-color, #03a9f4); cursor:pointer; text-decoration:none; }
  .pebs-wg .pebs-wg-klein { font-size:.78rem; line-height:1.35; color:var(--secondary-text-color, #727272); }
  .pebs-wg .pebs-wg-form { display:flex; flex-direction:column; gap:6px; padding:8px; border:1px solid var(--divider-color, #ddd); border-radius:10px; }
  .pebs-wg .pebs-wg-form textarea { box-sizing:border-box; width:100%; min-height:54px; resize:vertical; margin:0; font:inherit; font-size:.9rem;
    padding:6px 8px; border-radius:8px; border:1px solid var(--divider-color, #ddd); background:var(--card-background-color, #fff); color:var(--primary-text-color, #212121); }
  .pebs-wg .pebs-wg-form select { box-sizing:border-box; max-width:100%; margin:0; font:inherit; font-size:.85rem; padding:4px 6px; border-radius:8px;
    border:1px solid var(--divider-color, #ddd); background:var(--card-background-color, #fff); color:var(--primary-text-color, #212121); }
  .pebs-wg .pebs-wg-zeile { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
  .pebs-wg .pebs-wg-auftrag { border:1px solid var(--divider-color, #ddd); border-radius:10px; padding:6px 10px; font-size:.88rem; line-height:1.4; }
  .pebs-wg .pebs-wg-auftrag.pebs-wg-neu { border-color:var(--success-color, #43a047); }
  .pebs-wg .pebs-wg-q, .pebs-wg .pebs-wg-a { display:flex; align-items:flex-start; gap:8px; }
  .pebs-wg .pebs-wg-q > div, .pebs-wg .pebs-wg-a > div { min-width:0; flex:1; }
  .pebs-wg .pebs-wg-a { margin-top:6px; padding-top:6px; border-top:1px dashed var(--divider-color, #ddd); }
  .pebs-wg .pebs-wg-q > ha-icon, .pebs-wg .pebs-wg-a > ha-icon { --mdc-icon-size:18px; width:18px; height:18px; display:inline-flex; flex:none; margin:1px 0 0; color:var(--secondary-text-color, #727272); }
  .pebs-wg .pebs-wg-a > ha-icon { color:var(--primary-color, #03a9f4); }
  .pebs-wg .pebs-wg-text { white-space:pre-line; overflow-wrap:anywhere; }
  .pebs-wg .pebs-wg-auftrag .pebs-wg-zeile { margin-top:4px; }
  .pebs-wg .pebs-wg-auftrag .pebs-wg-form.pebs-wg-antwort { margin-top:6px; }
  .pebs-wg .pebs-wg-erl { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin-top:6px; padding:4px 8px; border-radius:8px;
    font-size:.85rem; line-height:1.35; background:rgba(67, 160, 71, .1); }
  .pebs-wg .pebs-wg-erl > span { flex:1; min-width:160px; overflow-wrap:anywhere; }
  .pebs-wg .pebs-wg-erl > ha-icon { --mdc-icon-size:18px; width:18px; height:18px; display:inline-flex; flex:none; margin:0; color:var(--success-color, #43a047); }
  .pebs-wg .pebs-wg-erl.pebs-wg-erl-fehler { background:rgba(219, 68, 55, .08); }
  .pebs-wg .pebs-wg-erl.pebs-wg-erl-fehler > ha-icon { color:var(--error-color, #db4437); }
  .pebs-wg .pebs-wg-erl.pebs-wg-erl-zurueck { background:transparent; padding-left:0; color:var(--secondary-text-color, #727272); }
  .pebs-wg .pebs-wg-erl.pebs-wg-erl-zurueck > ha-icon { color:inherit; }
  @media print { .pebs-wg { display:none !important; } }`;
// ------------------------------------------------------------------ Ende „Weitergeben“

// ----- Kleines Fragezeichen am Kopf der Karte (wie _hilfeK in den anderen peBs-Karten) -----
function pebsHilfeK(karte, key, titel, html) {
  if (!karte._hkOffen) {
    karte._hkOffen = new Set();
    const wurzel = karte.shadowRoot;
    if (wurzel && typeof wurzel.addEventListener === "function") wurzel.addEventListener("click", (ev) => {
      const b = ev.target && ev.target.closest ? ev.target.closest("[data-hk]") : null;
      if (!b) return;
      ev.preventDefault();
      ev.stopPropagation();
      const k = b.dataset.hk, auf = !karte._hkOffen.has(k);
      if (auf) karte._hkOffen.add(k); else karte._hkOffen.delete(k);
      wurzel.querySelectorAll(".hk-knopf").forEach((x) => {
        if (x.dataset.hk !== k) return;
        x.classList.toggle("an", auf);
        x.setAttribute("aria-expanded", String(auf));
        const i = x.querySelector("ha-icon");
        if (i) i.setAttribute("icon", auf ? "mdi:help-circle" : "mdi:help-circle-outline");
      });
      wurzel.querySelectorAll(".hk-text").forEach((x) => { if (x.dataset.hkText === k) x.hidden = !auf; });
    }, true);
  }
  const auf = karte._hkOffen.has(key);
  const knopf = `<button type="button" class="hk-knopf${auf ? " an" : ""}" data-hk="${key}" aria-expanded="${auf}" aria-label="Erklärung: ${titel}" title="Erklärung: ${titel}"><ha-icon icon="${auf ? "mdi:help-circle" : "mdi:help-circle-outline"}"></ha-icon></button>`;
  const text = `<div class="hk-text" data-hk-text="${key}"${auf ? "" : " hidden"}><div class="hk-inhalt">${html}</div><button type="button" class="hk-zu" data-hk="${key}"><ha-icon icon="mdi:chevron-up"></ha-icon>Zuklappen</button></div>`;
  return { knopf, text };
}

class WarmwasserKarte extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    PebsPosition.anbinden(this.shadowRoot);
    this._mk = new PebsMarkieren(this.shadowRoot, { tips: '.tip' });
    PebsLeeren.anbinden(this.shadowRoot); // ✕ zum Leeren in allen Eingabe- und Suchfeldern
    this._punkte = [];
    this._wahl = { idx: null, art: null };
    this._breite = 0;
    this._hover = false;
  }

  static getStubConfig() {
    return {
      entity: 'sensor.warmwasser_status',
      stunden: 12,
    };
  }

  static getConfigForm() {
    return {
      schema: [
        { name: 'entity', selector: { entity: { domain: 'sensor' } } },
        { name: 'temperatur', selector: { entity: { domain: 'sensor' } } },
        { name: 'titel', selector: { text: {} } },
        {
          type: 'grid',
          name: '',
          schema: [
            { name: 'min', selector: { number: { min: 0, max: 60, step: 1, mode: 'box', unit_of_measurement: '°C' } } },
            { name: 'max', selector: { number: { min: 20, max: 90, step: 1, mode: 'box', unit_of_measurement: '°C' } } },
            { name: 'stunden', selector: { number: { min: 0, max: 48, step: 1, mode: 'box', unit_of_measurement: 'h' } } },
          ],
        },
        {
          type: 'grid',
          name: '',
          schema: [
            { name: 'szenarien', default: true, selector: { boolean: {} } },
            { name: 'nachheizen', default: true, selector: { boolean: {} } },
            { name: 'bescheid', default: true, selector: { boolean: {} } },
          ],
        },
        {
          name: 'bad_szenario',
          selector: {
            select: {
              mode: 'dropdown',
              options: [
                { value: 'wochenende', label: 'Nur am Wochenende' },
                { value: 'immer', label: 'Immer' },
                { value: 'nie', label: 'Nie (auch 2 Duschen + 1 Bad aus)' },
              ],
            },
          },
        },
      ],
      computeLabel: (s) =>
        ({
          entity: 'Status-Sensor (Prognose)',
          temperatur: 'Speichertemperatur',
          titel: 'Titel',
          min: 'Skala von',
          max: 'Skala bis',
          stunden: 'Verlauf (Stunden, 0 = aus)',
          szenarien: '„Reicht für …“ zeigen',
          nachheizen: 'Knopf „Jetzt nachheizen“',
          bescheid: '„Bescheid geben“ zeigen',
          bad_szenario: '„3 Duschen + 1 Bad“ zeigen',
        })[s.name],
      computeHelper: (s) =>
        s.name === 'entity'
          ? 'Standard: sensor.warmwasser_status. Personen für „Bescheid geben“ kommen aus der Integration (oder im YAML unter personen:)'
          : undefined,
    };
  }

  setConfig(config) {
    config = config || {};
    this._roh = config;
    const c = {
      titel: 'Warmwasser',
      ...config,
    };
    c.entity = config.entity || 'sensor.warmwasser_status';
    c.szenarien = config.szenarien !== false;
    c.nachheizen = config.nachheizen !== false;
    c.bescheid = config.bescheid !== false;
    c.bad_szenario = ['immer', 'nie'].includes(config.bad_szenario) ? config.bad_szenario : 'wochenende';
    c.personen = Array.isArray(config.personen) ? config.personen.filter((p) => p && p.entity) : [];
    c.ablaufStunden = ABLAUF_STUNDEN;
    c.kappe = 52;
    c.min = num(config.min) ?? 20;
    c.max = num(config.max) ?? 50;
    if (c.max <= c.min) c.max = c.min + 10;
    c.stunden = Math.max(0, Math.min(48, Math.round(num(config.stunden) ?? 12)));
    this._cfg = c;
    this._gebaut = false;
    this._punkte = [];
    this._verlaufGeladen = 0;
    this._aufloesen();
    if (this._hass) this._alles();
  }

  // Entitäten: aus der Konfiguration, sonst aus den Attributen des Status-Sensors der Integration.
  // Gibt true zurück, wenn sich die Speichertemperatur ändert.
  _aufloesen() {
    const r = this._roh || {};
    const c = this._cfg;
    const st = this._hass && this._hass.states[c.entity];
    const a = (st && st.attributes) || {};
    const ent = a.entitaeten || {};
    const q = a.quellen || {};
    for (const k of ['duschen_ab', 'baden_ab', 'speicher_liter', 'liter_dusche', 'liter_bad']) c[k] = r[k] || ent[k] || null;
    const vorher = c.temperatur;
    c.temperatur = r.temperatur || q.temperatur || null;
    const eigene = Array.isArray(r.personen) ? r.personen.filter((p) => p && p.entity) : [];
    c.personen = eigene.length ? eigene : Array.isArray(a.personen) ? a.personen.filter((p) => p && p.entity) : [];
    c.ablaufStunden = num(a.bescheid_stunden) ?? ABLAUF_STUNDEN;
    c.kappe = num(a.nachheizen_max) ?? 52;
    return vorher !== undefined && vorher !== c.temperatur;
  }

  getCardSize() {
    if (!this._cfg) return 6;
    const c = this._cfg;
    return 4 + (c.stunden ? 2 : 0) + (c.szenarien ? 2 : 0) + (c.bescheid && c.personen.length ? 2 : 0);
  }

  getGridOptions() {
    return { columns: 12, min_columns: 6, rows: 'auto' };
  }

  connectedCallback() {
    if (!this._takt) this._takt = setInterval(() => this._tick(), 30000);
    this._beobachten();
  }

  disconnectedCallback() {
    clearInterval(this._takt);
    clearTimeout(this._frageTimer);
    this._takt = null;
    if (this._ro) {
      this._ro.disconnect();
      this._ro = null;
    }
  }

  set hass(hass) {
    const alt = this._hass;
    this._hass = hass;
    if (!this._cfg) return;
    const neueQuelle = this._aufloesen();
    if (!this._gebaut) {
      this._alles();
      return;
    }
    if (neueQuelle) {
      this._punkte = [];
      this._verlaufGeladen = 0;
      this._ladeVerlauf();
    }
    const t = hass.states[this._cfg.temperatur];
    if (alt && t && alt.states[this._cfg.temperatur] !== t) this._punktDazu(t);
    const dunkel = !!(hass.themes && hass.themes.darkMode);
    const geaendert =
      !alt || dunkel !== this._dunkel || this._ids().some((id) => alt.states[id] !== hass.states[id]);
    if (geaendert) {
      this._dunkel = dunkel;
      this._render();
      this._zeichneVerlauf();
    }
  }

  _ids() {
    const c = this._cfg;
    const ids = [c.entity, c.temperatur, c.duschen_ab, c.baden_ab];
    // Personen nur beobachten, wenn „Bescheid geben“ gezeigt wird
    (c.bescheid ? c.personen : []).forEach((p) => {
      ids.push(p.entity);
      if (p.person) ids.push(p.person);
    });
    return ids;
  }

  _alles() {
    this._bauen();
    this._dunkel = !!(this._hass.themes && this._hass.themes.darkMode);
    this._render();
    this._ladeVerlauf();
  }

  _bauen() {
    this.shadowRoot.innerHTML = `<style>${STIL}</style>
      <ha-card>
        <div class="karte">
          <div class="haupt"></div>
          <div class="verlauf"></div>
          <details class="werte"><summary>Werte</summary><div class="tabelle"></div></details>
          <div class="bescheid"></div>
        </div>
      </ha-card>`;
    const r = this.shadowRoot;
    this._karte = r.querySelector('.karte');
    this._haupt = r.querySelector('.haupt');
    this._verlaufBox = r.querySelector('.verlauf');
    this._werte = r.querySelector('.werte');
    this._tabelle = r.querySelector('.tabelle');
    this._bescheidBox = r.querySelector('.bescheid');
    const card = r.querySelector('ha-card');
    card.addEventListener('click', (e) => this._klick(e));
    card.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target && e.target.getAttribute && e.target.getAttribute('role') === 'button') {
        e.preventDefault();
        this._klick(e);
      }
    });
    this._werte.addEventListener('toggle', () => {
      if (this._werte.open) this._zeichneTabelle();
    });
    this._gebaut = true;
    if (this._ro) {
      this._ro.disconnect();
      this._ro = null;
    }
    this._beobachten();
  }

  _beobachten() {
    if (this._ro || !this._karte || typeof ResizeObserver === 'undefined') return;
    this._ro = new ResizeObserver((eintraege) => {
      const b = Math.round(eintraege[0].contentRect.width);
      if (b && Math.abs(b - this._breite) > 2) {
        this._breite = b;
        this._render();
        this._zeichneVerlauf();
      }
    });
    this._ro.observe(this._karte);
  }

  _tick() {
    if (!this._hass || !this._gebaut) return;
    this._render();
    if (this._cfg.stunden && Date.now() - this._verlaufGeladen > 30 * 60000) this._ladeVerlauf();
    else this._zeichneVerlauf();
  }

  // ---------- Daten ----------

  async _ladeVerlauf() {
    const c = this._cfg;
    const id = c.temperatur;
    if (!c.stunden || !id || !this._hass || this._laedt) {
      this._zeichneVerlauf();
      return;
    }
    this._laedt = true;
    this._zeichneVerlauf();
    try {
      const start = new Date(Date.now() - c.stunden * 3600000);
      const res = await this._hass.callWS({
        type: 'history/history_during_period',
        start_time: start.toISOString(),
        entity_ids: [id],
        minimal_response: true,
        no_attributes: true,
        significant_changes_only: false,
      });
      const zeilen = (res && res[id]) || [];
      this._punkte = zeilen
        .map((z) => ({ t: (z.lu ?? z.lc) * 1000, v: num(z.s) }))
        .filter((p) => p.v != null && Number.isFinite(p.t))
        .sort((a, b) => a.t - b.t);
      this._verlaufGeladen = Date.now();
    } catch (err) {
      console.warn('warmwasser-karte: Verlauf konnte nicht geladen werden', err);
      this._verlaufGeladen = Date.now() - 25 * 60000; // in 5 Minuten neu versuchen
    }
    this._laedt = false;
    this._zeichneVerlauf();
    if (this._werte && this._werte.open) this._zeichneTabelle();
  }

  _punktDazu(st) {
    const v = num(st.state);
    if (v == null) return;
    const t = Date.parse(st.last_updated) || Date.now();
    const letzte = this._punkte[this._punkte.length - 1];
    if (letzte && t <= letzte.t) return;
    this._punkte.push({ t, v });
    const grenze = Date.now() - (this._cfg.stunden + 1) * 3600000;
    while (this._punkte.length > 2 && this._punkte[1].t < grenze) this._punkte.shift();
  }

  _fenster(t0) {
    const out = [];
    let vorher = null;
    for (const q of this._punkte) {
      if (q.t < t0) vorher = q;
      else out.push(q);
    }
    if (vorher) out.unshift({ t: t0, v: vorher.v });
    return out;
  }

  // ---------- Darstellung ----------

  _render() {
    if (!this._gebaut || !this._hass) return;
    if (this._mk.halten(() => this._render())) return;
    const h = this._hass;
    const c = this._cfg;
    const st = h.states[c.entity];
    if (!st) {
      this._haupt.innerHTML = `<div class="hinweis">Entität ${esc(c.entity)} nicht gefunden.</div>`;
      this._bescheidBox.innerHTML = '';
      return;
    }
    const a = st.attributes || {};
    const tSt = h.states[c.temperatur];
    const t = num(tSt && tSt.state) ?? num(a.temperatur);
    const s = STATUS[st.state];
    const du = num(a.duschen_ab) ?? num(h.states[c.duschen_ab] && h.states[c.duschen_ab].state);
    const ba = num(a.baden_ab) ?? num(h.states[c.baden_ab] && h.states[c.baden_ab].state);
    const ziel = num(a.wp_ziel);
    const heizt = a.wp_heizt === true;
    const rate = num(a.aufheizrate);
    const gesperrt = a.duschen_grund === 'gesperrt' || a.baden_grund === 'gesperrt';
    const boost = a.nachheizen === true;

    let wp;
    if (heizt && boost) wp = `<div class="wp an"><span class="punkt"></span>WP heizt nach auf ${kurz(ziel)} °C</div>`;
    else if (heizt) wp = `<div class="wp an"><span class="punkt"></span>WP heizt${rate != null && rate > 0.5 ? ` · +${zahl(rate)} °C/h` : ''}</div>`;
    else if (gesperrt) wp = `<div class="wp"><span class="punkt"></span>WP gesperrt (EVU)</div>`;
    else if (boost) wp = `<div class="wp"><span class="punkt"></span>WP startet gleich</div>`;
    else wp = `<div class="wp"><span class="punkt"></span>WP ruht${ziel != null ? ` · Ziel ${kurz(ziel)} °C` : ''}</div>`;

    const pille = s
      ? `<div class="pille" style="background:${rgba(s.farbe, 0.16)};box-shadow:inset 0 0 0 1px ${rgba(s.farbe, 0.45)}"><ha-icon icon="${s.icon}" style="color:${s.farbe}"></ha-icon>${esc(s.text)}</div>`
      : `<div class="pille" style="background:var(--secondary-background-color)"><ha-icon icon="mdi:help-circle-outline"></ha-icon>Keine Daten</div>`;

    // Balken (Meter): Füllung bis zur aktuellen Temperatur in der Statusfarbe,
    // die Spur in einer hellen Stufe derselben Farbe, Striche bei den Schwellen.
    const farbe = s ? s.farbe : '#898781';
    const pos = (v) => Math.max(0, Math.min(100, ((v - c.min) / (c.max - c.min)) * 100));
    const breite = this._breite || 300;
    const pDu = du != null ? pos(du) : null;
    const pBa = ba != null ? pos(ba) : null;
    let kDu = '';
    let kBa = '';
    if (pDu != null && pBa != null && ((pBa - pDu) * breite) / 100 < 44) {
      kDu = ' links';
      kBa = ' rechts';
    }
    const randKlasse = (p, k) => (p < 7 ? ' rechts' : p > 93 ? ' links' : k);
    const marken = [pDu, pBa].filter((p) => p != null).map((p) => `<div class="marke" style="left:${p.toFixed(2)}%"></div>`).join('');
    const enden =
      (pDu == null || pDu > 12 ? `<span class="ende">${kurz(c.min)}°</span>` : '') +
      (pBa == null || pBa < 88 ? `<span class="ende r">${kurz(c.max)}°</span>` : '');
    const skala =
      enden +
      (pDu != null
        ? `<span class="s${randKlasse(pDu, kDu)}" style="left:${pDu.toFixed(2)}%" role="button" tabindex="0" data-action="more-info" data-entity="${esc(c.duschen_ab)}" title="Duschen ab ${esc(kurz(du))} °C – tippen zum Ändern"><ha-icon icon="${ARTEN.Duschen.icon}"></ha-icon>${esc(kurz(du))}</span>`
        : '') +
      (pBa != null
        ? `<span class="s${randKlasse(pBa, kBa)}" style="left:${pBa.toFixed(2)}%" role="button" tabindex="0" data-action="more-info" data-entity="${esc(c.baden_ab)}" title="Baden ab ${esc(kurz(ba))} °C – tippen zum Ändern"><ha-icon icon="${ARTEN.Baden.icon}"></ha-icon>${esc(kurz(ba))}</span>`
        : '');

    const hk = this._hilfeAllgemein(a, du, ba);
    this._haupt.innerHTML = `
      <div class="kopf"><div class="titel">${esc(c.titel)}</div>${wp}${hk.knopf}</div>${hk.text}
      <div class="held" role="button" tabindex="0" data-action="more-info" data-entity="${esc(c.temperatur)}" title="Verlauf der Speichertemperatur">
        <div class="zahl">${zahl(t)}<span class="einheit">°C</span></div>${pille}
      </div>
      <div class="meter" role="meter" aria-label="Speichertemperatur" aria-valuemin="${c.min}" aria-valuemax="${c.max}" aria-valuenow="${t ?? ''}" aria-valuetext="${esc(zahl(t))} °C, ${esc(s ? s.text : 'keine Daten')}">
        <div class="spur" style="background:${rgba(farbe, 0.22)}">
          <div class="fuell" style="width:${t == null ? 0 : pos(t).toFixed(2)}%;background:${farbe}"></div>${marken}
        </div>
        <div class="skala">${skala}</div>
      </div>
      <div class="ww-einschaetzung">
        <div class="eta">
          ${this._etaZeile('Duschen', du, a, c.duschen_ab)}
          ${this._etaZeile('Baden', ba, a, c.baden_ab)}
        </div>
        ${this._szenarien(a)}
        ${PebsWeitergeben.knoepfe(this, { id: `warmwasser:${c.entity}`, titel: `${c.titel}: ${zahl(t)} °C – ${s ? s.text : 'keine Daten'}`, dom: '.ww-einschaetzung', quelle: HERKUNFT, tags: ['Haus'] }, { kompakt: true })}
      </div>
      ${this._nachheizenBereich(a, t)}`;

    this._renderBescheid(st, a);
  }

  // ---------- Erklärung ----------

  /* Erklärung hinter dem kleinen grünen Fragezeichen in der Kopfzeile; offen bleibt sie auch nach dem Neuzeichnen. Leere Punkte fallen weg. */
  _hilfe(key, titel, punkte, nachsatz = '') {
    return pebsHilfeK(this, key, titel, `<ul>${punkte.filter(Boolean).map((p) => `<li>${p}</li>`).join('')}</ul>${nachsatz ? `<p>${nachsatz}</p>` : ''}`);
  }

  _hilfeAllgemein(a, du, ba) {
    const c = this._cfg;
    return this._hilfe('allgemein', 'Wichtig zu wissen', [
      '<b>Einstellungen in Feldern (neu in 1.15):</b> Auch „Vorlauf & Rücklauf“ und der Fortschrittsbalken lassen sich jetzt so ändern: Dashboard bearbeiten (Stift oben rechts), dann bei der Karte „Bearbeiten“. Alles steht dort in Feldern, ohne Code.',
      '<b>Kleines Fragezeichen (neu in 1.14):</b> Diese Erklärung steht hinter dem kleinen grünen Fragezeichen rechts in der Kopfzeile der Karte – Tippen öffnet sie, ein zweiter Tipp oder „Zuklappen“ schließt sie. Die Zeile „Wichtig zu wissen“ unten in der Karte gibt es nicht mehr.',
      '<b>Fragen an Claude als orange Zahl (neu in 1.11):</b> Fragst du Claude unter der Einschätzung, steht eine orange Zahl mit Sprechblase am Knopf „Claude fragen“ – vom Absenden, bis du die Antwort gesehen hast. Links im Menü zählt sie unter „Fragen an Claude“ (peBs Menü-Zahlen, ausgeschaltet grau). Die Karte hat nur diesen einen Eintrag – eine Zahl neben der Kartenüberschrift gibt es bewusst nicht.',
      `Aus der Temperatur im Speicher rechnet die Karte, ob das Warmwasser zum Duschen${du != null ? ` (ab ${esc(kurz(du))} °C)` : ''} oder Baden${ba != null ? ` (ab ${esc(kurz(ba))} °C)` : ''} reicht – und wenn nicht, wann wieder: aus dem Ziel der Wärmepumpe, ob sie gerade heizt, der Sperrzeit des Netzbetreibers und der Aufheizrate.`,
      'Die Schwellen änderst du, indem du die Zahlen an den Strichen unter dem Balken antippst. Ein Tipp auf die große Temperatur zeigt deren Verlauf.',
      c.szenarien !== false ? `„Reicht der Speicher für …“ rechnet mit den Annahmen der Integration (Speichergröße, Liter je Dusche und je Bad)${num(a.speicher_liter) != null ? ` – zurzeit ${esc(kurz(num(a.speicher_liter)))} l Speicher` : ''}.` : '',
      c.szenarien !== false && c.bad_szenario !== 'nie' ? `<b>Baden (neu in 1.10):</b> „2 Duschen + 1 Bad“ und die Liter für ein Bad stehen jetzt jeden Tag da${c.bad_szenario === 'wochenende' ? ', „3 Duschen + 1 Bad“ nur samstags und sonntags (in den Einstellungen der Karte auf „Immer“ umstellbar)' : ''}. Tippst du unten bei „Annahme“ auf Speicher, Dusche oder Bad, kannst du die Liter ändern.` : '',
      c.nachheizen !== false ? '<b>Nachheizen</b> hebt die Sollwerte der Wärmepumpe kurz so weit an, dass sie sofort startet. Ist das Ziel erreicht oder hört sie auf, kommen die normalen Werte zurück – spätestens nach 5 Stunden, auch nach einem Neustart. Jeder Knopf fragt vorher nach; der große erscheint nur, wenn Nachheizen gerade etwas bringt.' : '',
      c.bescheid !== false ? '<b>Bescheid geben</b>: Person und Duschen oder Baden wählen – sobald es reicht, kommt eine Nachricht aufs Handy. Ein Wunsch, der nicht erfüllt wird, endet nach 4 Stunden mit einer leisen Info.' : '',
      'Unter „Werte“ stehen die tiefsten und höchsten Temperaturen je Stunde.',
      '<b>Weitergeben und fragen:</b> Unter „Reicht der Speicher für …“ (bzw. unter Duschen und Baden) stehen <b>Kopieren</b>, <b>Teilen</b>, <b>Als Aufgabe</b> und <b>Claude fragen</b> – mit Temperatur, Duschen/Baden ab wann und den Szenarien. Teilen schickt den Text an eine App (in der Android-App von Home Assistant „Teilen mit …“, dort „Nur einmal“ wählen), Als Aufgabe öffnet das Formular von peBs Familienaufgaben vorausgefüllt (Tag #Haus), Claude fragen schickt die Frage samt Text an den peBs Assistenten – die Antwort steht darunter. Unter der letzten Antwort von Claude steht <b>Antworten</b> (neu in 1.9): Das Feld öffnet sich genau dort, und Claude sieht beim Antworten seine Antwort davor.',
      '<b>Markieren und kopieren:</b> Texte und Zahlen lange antippen (Handy, Tablet) oder mit der Maus ziehen bzw. doppelt klicken – dann wie gewohnt kopieren. Solange etwas markiert ist, aktualisiert sich die Karte nicht, damit die Markierung bleibt; danach holt sie es nach. In Diagrammen zeigt ein Tipp auf einen Balken, Punkt oder ein Stück die Werte in einem Zettel: Er bleibt stehen, bis du daneben tippst, lässt sich markieren und hat „Kopieren“ für alles.',
      '<b>✕ zum Leeren:</b> Im Textfeld von „Claude fragen“ bzw. „Antworten“ steht oben rechts ein ✕, sobald etwas drinsteht und du darin schreibst (am Rechner auch beim Darüberfahren). Ein Tipp darauf leert das Feld, Strg+Z holt den Text gleich danach zurück.',
      `<b>Ansicht bleibt stehen (neu in 1.8):</b> Was du antippst, bleibt an seiner Stelle auf dem Bildschirm – auch wenn die Karte neu zeichnet oder kurz lädt. Verschwindet es (etwa weil es erledigt ist), rückt das Nächste an seinen Platz. Aufgeklapptes rollt nur so weit ins Bild, dass sein Anfang zu sehen ist – nie mehr von selbst ganz nach oben. Sobald du selbst rollst, hält die Karte nichts mehr fest.`,
    ]);
  }

  // ---------- Reicht für … (Szenarien) ----------

  _sichtbareSzenarien(a) {
    const c = this._cfg;
    if (!c.szenarien || !Array.isArray(a.szenarien)) return [];
    const grossesBad = c.bad_szenario === 'immer' || (c.bad_szenario === 'wochenende' && a.wochenende === true);
    return a.szenarien.filter((s) => {
      if (!s) return false;
      if (!(num(s.baeder) > 0)) return true;
      if (c.bad_szenario === 'nie') return false;
      return num(s.duschen) < 3 || grossesBad; // „2 Duschen + 1 Bad“ jeden Tag, „3 Duschen + 1 Bad“ je nach Einstellung
    });
  }

  _szenarien(a) {
    const c = this._cfg;
    const liste = this._sichtbareSzenarien(a);
    if (!liste.length) return '';
    const grossesBad = liste.some((s) => num(s.baeder) > 0 && num(s.duschen) >= 3);
    const teil = (entity, text) =>
      `<span role="button" tabindex="0" data-action="more-info" data-entity="${esc(entity)}" title="Annahme ändern">${esc(text)}</span>`;
    const annahme = [
      teil(c.speicher_liter, `Speicher ${kurz(num(a.speicher_liter))} l`),
      teil(c.liter_dusche, `Dusche ${kurz(num(a.liter_dusche))} l`),
      c.bad_szenario !== 'nie' && num(a.liter_bad) != null ? teil(c.liter_bad, `Bad ${kurz(num(a.liter_bad))} l`) : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const tag = grossesBad && c.bad_szenario === 'wochenende' ? '<span class="tag">Wochenende</span>' : '';
    return `<div class="szenarien">
        <div class="ueber"><ha-icon icon="mdi:water-boiler"></ha-icon>Reicht der Speicher für …${tag}</div>
        ${liste.map((s) => this._szenarioZeile(s)).join('')}
        <div class="annahme">Annahme: ${annahme}</div>
      </div>`;
  }

  _szenarioZeile(s) {
    const bad = num(s.baeder) > 0;
    const noetig = num(s.noetig);
    const g = s.grund;
    let wann;
    if (g === 'bereit') {
      wann = `<div class="wann ja"><ha-icon icon="mdi:check-circle"></ha-icon><b>reicht</b></div>`;
    } else if ((g === 'heizt' || g === 'startet') && s.um) {
      const ms = Date.parse(s.um);
      const min = Math.max(0, Math.round((ms - Date.now()) / 60000));
      wann = `<div class="wann"><b>ca. ${esc(uhr(ms))} Uhr</b><span>${esc(inMin(min))}</span></div>`;
    } else if (g === 'nachheizen' && this._cfg.nachheizen && noetig != null) {
      wann = `<div class="wann">${this._miniKnopf(noetig, num(s.nachheizen_minuten))}</div>`;
    } else {
      wann = `<div class="wann info">${esc(KURZ_GRUND[g] || s.text || '–')}</div>`;
    }
    return `<div class="zeile">
        <ha-icon class="art" icon="${bad ? 'mdi:bathtub' : 'mdi:shower-head'}"></ha-icon>
        <div class="was"><span>${esc(s.name)}</span><span class="klein">ab ${esc(kurz(noetig))} °C</span></div>
        ${wann}
      </div>`;
  }

  _miniKnopf(x, min) {
    const z = zielRund(x, this._cfg.kappe);
    return `<button class="mini" data-action="nachheizen" data-ziel="${z}" data-min="${min ?? ''}" title="Wärmepumpe jetzt auf ${esc(kurz(z))} °C nachheizen lassen"><ha-icon icon="mdi:fire"></ha-icon>Nachheizen${
      min != null ? ` <small>· ${esc(dauer(min))}</small>` : ''
    }</button>`;
  }

  // ---------- Jetzt nachheizen ----------

  _nachheizenBereich(a, t) {
    const c = this._cfg;
    if (!c.nachheizen) return '';
    const laeuft = a.nachheizen === true;
    const heizt = a.wp_heizt === true;
    const gesperrt = a.duschen_grund === 'gesperrt' || a.baden_grund === 'gesperrt';
    const f = this._frage;
    if (f && f.bis > Date.now()) {
      const erhoehen = laeuft && f.ziel > (num(a.nachheizen_ziel) ?? 0);
      return `<div class="frage" role="group" aria-label="Nachheizen bestätigen">
          <ha-icon icon="mdi:fire"></ha-icon>
          <span><span>${erhoehen ? 'Nachheizen erhöhen auf' : 'Wärmepumpe jetzt nachheizen auf'} <b>${esc(kurz(f.ziel))}&nbsp;°C</b>?</span>
            <small>${f.min != null ? `dauert ca. ${esc(dauer(f.min))} · ` : ''}danach gelten wieder die normalen Werte</small></span>
          <div class="knoepfe"><button class="los" data-action="nh-start">Starten</button><button class="los zweit" data-action="nh-nein">Nein</button></div>
        </div>`;
    }
    this._frage = null;
    if (laeuft) {
      const ziel = num(a.nachheizen_ziel);
      const min = num(a.nachheizen_minuten);
      let info;
      if (gesperrt && !heizt) info = 'wartet auf das Ende der EVU-Sperre';
      else if (min != null && min > 0) info = `fertig ca. ${uhr(Date.now() + min * 60000)} Uhr · ${inMin(min)}`;
      else info = 'gleich fertig';
      return `<div class="laeuft">
          <span class="punkt${heizt ? '' : ' ruhig'}"></span>
          <span><span>Nachheizen auf <b>${esc(kurz(ziel))}&nbsp;°C</b> ${heizt ? 'läuft' : 'startet'}</span><small>${esc(info)}</small></span>
          <button class="los zweit" data-action="nh-stop">Abbrechen</button>
        </div>`;
    }
    // Allgemeiner Knopf nur, wenn er etwas bringt: WP ruht, Speicher unter Komfort
    // und Duschen/Baden oder ein gezeigtes Szenario wartet sonst noch.
    const komfort = num(a.komfort_normal) ?? num(a.nachheizen_ziel);
    const warten = ['wartet', 'komfort', 'gesperrt'];
    const nuetzlich =
      warten.includes(a.duschen_grund) ||
      warten.includes(a.baden_grund) ||
      this._sichtbareSzenarien(a).some((s) => warten.includes(s.grund));
    if (heizt || t == null || komfort == null || t >= komfort - 0.3 || !nuetzlich) return '';
    const min = num(a.nachheizen_minuten);
    return `<button class="nachheizen" data-action="nachheizen" data-ziel="${komfort}" data-min="${gesperrt ? '' : min ?? ''}">
        <ha-icon icon="mdi:fire"></ha-icon><span>Jetzt nachheizen auf ${esc(kurz(komfort))} °C</span>
        <small>${gesperrt ? 'nach der EVU-Sperre' : min != null && min > 0 ? `ca. ${esc(dauer(min))}` : ''}</small>
      </button>`;
  }

  _etaZeile(art, ab, a, abEntity) {
    const A = ARTEN[art];
    const grund = a[`${A.schluessel}_grund`];
    const text = a[`${A.schluessel}_text`];
    const um = a[`${A.schluessel}_um`];
    let wann;
    if (grund === 'bereit') {
      wann = `<div class="wann ja"><ha-icon icon="mdi:check-circle"></ha-icon><b>jetzt</b></div>`;
    } else if ((grund === 'heizt' || grund === 'startet') && um) {
      const ms = Date.parse(um);
      const min = Math.max(0, Math.round((ms - Date.now()) / 60000));
      wann = `<div class="wann"><b>ca. ${esc(uhr(ms))} Uhr</b><span>${esc(inMin(min))}${grund === 'startet' ? ' · WP startet gleich' : ''}</span></div>`;
    } else if (grund === 'nachheizen' && this._cfg.nachheizen && ab != null) {
      wann = `<div class="wann">${this._miniKnopf(ab, num(a[`${A.schluessel}_nachheizen_minuten`]))}</div>`;
    } else {
      wann = `<div class="wann info">${esc(text || '–')}</div>`;
    }
    return `<div class="zeile">
        <ha-icon class="art" icon="${A.icon}"></ha-icon>
        <div class="was"><span>${art}</span><span class="ab" role="button" tabindex="0" data-action="more-info" data-entity="${esc(abEntity)}" title="Schwelle ändern">ab ${esc(kurz(ab))} °C</span></div>
        ${wann}
      </div>`;
  }

  _standardArt(status) {
    return status === 'Zu kalt' ? 'Duschen' : 'Baden';
  }

  _erfuellt(art, status) {
    return art === 'Duschen' ? status === 'Duschen' || status === 'Baden' : status === 'Baden';
  }

  _renderBescheid(st, a) {
    const c = this._cfg;
    const h = this._hass;
    if (!c.bescheid || !c.personen.length) {
      this._bescheidBox.innerHTML = '';
      return;
    }
    if (this._wahl.idx == null || this._wahl.idx >= c.personen.length) {
      const uid = h.user && h.user.id;
      const i = c.personen.findIndex((p) => p.person && h.states[p.person] && h.states[p.person].attributes.user_id === uid);
      this._wahl.idx = i >= 0 ? i : 0;
    }
    const status = st.state;
    const art = this._wahl.art || this._standardArt(status);
    const p = c.personen[this._wahl.idx];
    const pName = this._name(p);
    const offen = h.states[p.entity] ? h.states[p.entity].state : null;

    const chips = c.personen
      .map((q, i) => {
        const pst = q.person ? h.states[q.person] : null;
        const bild = pst && pst.attributes.entity_picture;
        const name = this._name(q);
        const w = h.states[q.entity] ? h.states[q.entity].state : null;
        const hat = w === 'Duschen' || w === 'Baden';
        const an = i === this._wahl.idx;
        return `<button class="chip${an ? ' an' : ''}" data-action="person" data-idx="${i}" aria-pressed="${an}">${
          bild ? `<img src="${esc(bild)}" alt="">` : `<span class="initial">${esc(name.charAt(0))}</span>`
        }<span>${esc(name)}</span>${hat ? `<ha-icon class="glocke" icon="mdi:bell-ring" title="wartet auf ${esc(w)}"></ha-icon>` : ''}</button>`;
      })
      .join('');

    const segment = Object.keys(ARTEN)
      .map(
        (k) =>
          `<button class="${k === art ? 'an' : ''}" data-action="art" data-art="${k}" aria-pressed="${k === art}"><ha-icon icon="${ARTEN[k].icon}"></ha-icon>${k}</button>`
      )
      .join('');

    const knopf =
      offen === art
        ? `<button class="los zweit" data-action="loeschen" data-entity="${esc(p.entity)}">Erinnerung löschen</button>`
        : `<button class="los" data-action="senden" title="${esc(pName)} bekommt eine Nachricht aufs Handy">${this._erfuellt(art, status) ? 'Jetzt Bescheid geben' : 'Bescheid geben'}</button>`;

    const liste = c.personen
      .map((q) => {
        const qs = h.states[q.entity];
        const w = qs ? qs.state : null;
        if (w !== 'Duschen' && w !== 'Baden') return '';
        const k = ARTEN[w].schluessel;
        const g = a[`${k}_grund`];
        const um = a[`${k}_um`];
        const wann = g === 'bereit' ? 'jetzt' : um ? `ca. ${uhr(Date.parse(um))}` : KURZ_GRUND[g] || 'später';
        const seit = Date.parse(qs.last_changed);
        const ende = seit ? `endet ${uhr(seit + c.ablaufStunden * 3600000)}` : '';
        const name = this._name(q);
        return `<div class="offen"><ha-icon icon="${ARTEN[w].icon}"></ha-icon><span><b>${esc(name)}</b> · ${w} · ${esc(wann)}<small>${esc(ende)}</small></span><button class="weg" data-action="loeschen" data-entity="${esc(q.entity)}" aria-label="Erinnerung für ${esc(name)} löschen" title="Erinnerung löschen"><ha-icon icon="mdi:close"></ha-icon></button></div>`;
      })
      .join('');

    this._bescheidBox.innerHTML = `
      <div class="ueber"><ha-icon icon="mdi:bell-ring-outline"></ha-icon>Bescheid geben, sobald es reicht</div>
      <div class="chips">${chips}</div>
      <div class="reihe"><div class="segment" role="group" aria-label="Wofür">${segment}</div>${knopf}</div>
      <div class="liste">${liste}</div>`;
  }

  _name(p) {
    const pst = p.person && this._hass.states[p.person];
    return p.name || (pst && pst.attributes.friendly_name) || p.entity;
  }

  _zeichneVerlauf() {
    if (this._mk.halten(() => this._zeichneVerlauf())) return;
    const box = this._verlaufBox;
    const c = this._cfg;
    if (!box || !this._hass) return;
    if (!c.stunden) {
      box.hidden = true;
      this._werte.hidden = true;
      return;
    }
    box.hidden = false;
    this._werte.hidden = false;
    if (this._hover) {
      this._spaeter = true;
      return;
    }
    const st = this._hass.states[c.entity];
    const a = (st && st.attributes) || {};
    const W = Math.max(160, this._breite || box.clientWidth || 300);
    const H = 96;
    const oben = 8;
    const unten = 20;
    const rechts = 6; // Platz für den Endpunkt samt Ring
    const jetzt = Date.now();
    const t0 = jetzt - c.stunden * 3600000;
    const pts = this._fenster(t0);
    if (!pts.length) {
      box.innerHTML = `<div class="leer">${this._laedt ? 'Verlauf wird geladen …' : 'Noch kein Verlauf'}</div>`;
      return;
    }
    const du = num(a.duschen_ab);
    const ba = num(a.baden_ab);
    let lo = Math.min(...pts.map((p) => p.v));
    let hi = Math.max(...pts.map((p) => p.v));
    if (du != null) lo = Math.min(lo, du);
    if (ba != null) hi = Math.max(hi, ba);
    lo = Math.floor(lo - 1);
    hi = Math.ceil(hi + 1);
    const x = (t) => ((t - t0) / (jetzt - t0)) * (W - rechts);
    const y = (v) => oben + ((hi - v) / (hi - lo)) * (H - oben - unten);
    const boden = y(lo);
    let d = '';
    pts.forEach((p, i) => {
      d += `${i ? 'L' : 'M'}${x(p.t).toFixed(1)} ${y(p.v).toFixed(1)}`;
    });
    const letzte = pts[pts.length - 1];
    const ex = W - rechts;
    const ey = y(letzte.v);
    d += `L${ex.toFixed(1)} ${ey.toFixed(1)}`;
    const flaeche = `${d}L${ex.toFixed(1)} ${boden.toFixed(1)}L${x(pts[0].t).toFixed(1)} ${boden.toFixed(1)}Z`;
    const serie = this._dunkel ? '#3987e5' : '#2a78d6';
    const ring = 'stroke:var(--card-background-color, var(--ha-card-background, #fff))';

    // Zeitachse: volle Stunden, je nach Zeitraum jede 1./3./6./12. Stunde
    const schritt = c.stunden <= 6 ? 1 : c.stunden <= 12 ? 3 : c.stunden <= 24 ? 6 : 12;
    const erste = new Date(t0);
    erste.setMinutes(0, 0, 0);
    let achse = '';
    for (let tt = erste.getTime() + 3600000; tt < jetzt; tt += 3600000) {
      const stunde = new Date(tt).getHours();
      if (stunde % schritt) continue;
      const xx = x(tt);
      if (xx < 16 || xx > W - 46) continue;
      achse += `<line class="raster" x1="${xx.toFixed(1)}" x2="${xx.toFixed(1)}" y1="${oben}" y2="${boden.toFixed(1)}"/><text class="achse" x="${xx.toFixed(1)}" y="${H - 5}" text-anchor="middle">${String(stunde).padStart(2, '0')}:00</text>`;
    }
    achse += `<text class="achse" x="${W}" y="${H - 5}" text-anchor="end">jetzt</text>`;

    // Schwellen als gestrichelte Linien mit Beschriftung links
    const linien = [];
    if (du != null) linien.push({ v: du, farbe: ARTEN.Duschen.farbe, text: `Duschen ${kurz(du)} °C` });
    if (ba != null && ba !== du) linien.push({ v: ba, farbe: ARTEN.Baden.farbe, text: `Baden ${kurz(ba)} °C` });
    let schwellen = '';
    linien.forEach((l, i) => {
      const yy = y(l.v);
      let ly = yy - 3;
      if (i === 0 && linien[1] && Math.abs(y(linien[1].v) - yy) < 13) ly = yy + 11;
      schwellen += `<line x1="0" x2="${W}" y1="${yy.toFixed(1)}" y2="${yy.toFixed(1)}" stroke="${l.farbe}" stroke-width="1" stroke-dasharray="4 3"/><text class="schwelle-text" x="2" y="${ly.toFixed(1)}">${esc(l.text)}</text>`;
    });

    const werte = pts.map((p) => p.v);
    const tief = Math.min(...werte);
    const hoch = Math.max(...werte);
    const beschreibung = `Speichertemperatur der letzten ${c.stunden} Stunden: zwischen ${zahl(tief)} und ${zahl(hoch)} °C, jetzt ${zahl(letzte.v)} °C`;

    box.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(beschreibung)}">
        ${achse}
        <line class="basis" x1="0" x2="${W}" y1="${boden.toFixed(1)}" y2="${boden.toFixed(1)}"/>
        ${schwellen}
        <path d="${flaeche}" fill="${serie}" fill-opacity="0.1" stroke="none"/>
        <path d="${d}" fill="none" stroke="${serie}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
        <circle cx="${ex.toFixed(1)}" cy="${ey.toFixed(1)}" r="4" fill="${serie}" stroke-width="2" style="${ring}"/>
        <g class="zeiger" visibility="hidden">
          <line class="fadenkreuz" x1="0" x2="0" y1="${oben}" y2="${boden.toFixed(1)}"/>
          <circle r="4" fill="${serie}" stroke-width="2" style="${ring}"/>
        </g>
        <rect x="0" y="0" width="${W}" height="${H}" fill="transparent"/>
      </svg>
      <div class="tip" hidden><b></b><span></span></div>`;

    const svg = box.querySelector('svg');
    const zeiger = svg.querySelector('.zeiger');
    const faden = zeiger.querySelector('line');
    const punkt = zeiger.querySelector('circle');
    const tip = box.querySelector('.tip');
    const zeig = (ev) => {
      this._hover = true;
      const r = svg.getBoundingClientRect();
      const px = Math.max(0, Math.min(W - rechts, ev.clientX - r.left));
      const tt = t0 + (px / (W - rechts)) * (jetzt - t0);
      // nächstgelegener Messwert
      let p = pts[0];
      for (const q of pts) {
        if (Math.abs(q.t - tt) < Math.abs(p.t - tt)) p = q;
      }
      const xx = x(p.t);
      faden.setAttribute('x1', xx.toFixed(1));
      faden.setAttribute('x2', xx.toFixed(1));
      punkt.setAttribute('cx', xx.toFixed(1));
      punkt.setAttribute('cy', y(p.v).toFixed(1));
      zeiger.setAttribute('visibility', 'visible');
      tip.querySelector('b').textContent = `${zahl(p.v)} °C`;
      tip.querySelector('span').textContent = `${uhr(p.t)} Uhr`;
      tip.hidden = false;
      const tw = tip.offsetWidth || 90;
      tip.style.left = `${Math.max(0, Math.min(W - tw, xx - tw / 2))}px`;
    };
    const weg = () => {
      this._hover = false;
      zeiger.setAttribute('visibility', 'hidden');
      tip.hidden = true;
      if (this._spaeter) {
        this._spaeter = false;
        this._zeichneVerlauf();
      }
    };
    svg.addEventListener('pointermove', zeig);
    svg.addEventListener('pointerdown', zeig);
    svg.addEventListener('pointerleave', weg);
    svg.addEventListener('pointercancel', weg);
    svg.addEventListener('pointerup', (ev) => {
      if (ev.pointerType !== 'mouse') setTimeout(weg, 1500);
    });
    // Antippen: Wert und Uhrzeit als Zettel, der stehen bleibt – zum Markieren und Kopieren
    svg.addEventListener('click', (ev) => {
      if (tip.hidden) return;
      this._mk.zeigen({ text: `${tip.querySelector('b').textContent}\n${tip.querySelector('span').textContent}` }, ev, svg);
    });
  }

  _zeichneTabelle() {
    if (this._mk.halten(() => this._zeichneTabelle())) return;
    const c = this._cfg;
    const jetzt = Date.now();
    const t0 = jetzt - c.stunden * 3600000;
    const pts = this._fenster(t0);
    if (!pts.length) {
      this._tabelle.innerHTML = '<div class="leer">Keine Werte</div>';
      return;
    }
    const start = new Date(jetzt);
    start.setMinutes(0, 0, 0);
    const zeilen = [];
    for (let s = start.getTime(); s + 3600000 > t0; s -= 3600000) {
      const von = Math.max(s, t0);
      const bis = Math.min(s + 3600000, jetzt);
      const drin = [];
      let vorher = null;
      for (const p of pts) {
        if (p.t < von) vorher = p;
        else if (p.t < bis) drin.push(p.v);
      }
      if (vorher) drin.push(vorher.v);
      if (!drin.length) continue;
      zeilen.push(`<tr><td>${uhr(s)}–${s + 3600000 > jetzt ? 'jetzt' : uhr(s + 3600000)}</td><td>${zahl(Math.min(...drin))}</td><td>${zahl(Math.max(...drin))}</td></tr>`);
    }
    this._tabelle.innerHTML = `<table><thead><tr><th>Stunde</th><th>min °C</th><th>max °C</th></tr></thead><tbody>${zeilen.join('')}</tbody></table>`;
  }

  // ---------- Bedienung ----------

  _klick(e) {
    const el = e.target && e.target.closest ? e.target.closest('[data-action]') : null;
    if (!el) return;
    const aktion = el.dataset.action;
    if (aktion === 'more-info') this._mehrInfo(el.dataset.entity);
    else if (aktion === 'person') {
      this._wahl.idx = Number(el.dataset.idx);
      this._render();
    } else if (aktion === 'art') {
      this._wahl.art = el.dataset.art;
      this._render();
    } else if (aktion === 'senden') this._senden();
    else if (aktion === 'loeschen') this._loeschen(el.dataset.entity);
    else if (aktion === 'nachheizen') {
      const ziel = num(el.dataset.ziel);
      if (ziel == null) return;
      this._frage = { ziel, min: num(el.dataset.min), bis: Date.now() + FRAGE_SEKUNDEN * 1000 };
      this._render();
      clearTimeout(this._frageTimer);
      this._frageTimer = setTimeout(() => this._render(), FRAGE_SEKUNDEN * 1000 + 100);
      const start = this.shadowRoot.querySelector('[data-action="nh-start"]');
      if (start) start.focus();
    } else if (aktion === 'nh-nein') {
      this._frage = null;
      this._render();
    } else if (aktion === 'nh-start') this._nachheizenStart();
    else if (aktion === 'nh-stop') this._nachheizenStopp();
  }

  async _nachheizenStart() {
    const f = this._frage;
    this._frage = null;
    if (!f) return;
    this._render();
    try {
      const skript = this._cfg.nachheizen_skript;
      if (skript) {
        await this._hass.callService('script', 'turn_on', { entity_id: skript, variables: { ziel: f.ziel } });
      } else {
        const res = await this._hass.callService('warmwasser', 'nachheizen', { ziel: f.ziel }, undefined, true, true);
        const antwort = res && res.response;
        if (antwort && antwort.gestartet === false) {
          this._toast(antwort.meldung || 'Der Speicher ist schon warm genug.');
          return;
        }
      }
      this._toast(`Die Wärmepumpe heizt jetzt auf ${kurz(f.ziel)} °C nach${f.min ? ` (ca. ${dauer(f.min)})` : ''}.`);
    } catch (err) {
      this._toast(`Nachheizen konnte nicht starten: ${(err && err.message) || err}`);
    }
  }

  async _nachheizenStopp() {
    try {
      const skript = this._cfg.nachheizen_beenden;
      if (skript) await this._hass.callService('script', 'turn_on', { entity_id: skript, variables: { abbrechen: true } });
      else await this._hass.callService('warmwasser', 'nachheizen_beenden', { abbrechen: true });
      this._toast('Nachheizen abgebrochen – die normalen Werte gelten wieder.');
    } catch (err) {
      this._toast(`Konnte nicht abbrechen: ${(err && err.message) || err}`);
    }
  }

  async _senden() {
    const c = this._cfg;
    const h = this._hass;
    const p = c.personen[this._wahl.idx];
    const st = h.states[c.entity];
    if (!p || !st) return;
    const status = st.state;
    const art = this._wahl.art || this._standardArt(status);
    const name = this._name(p);
    const um = (st.attributes || {})[`${ARTEN[art].schluessel}_um`];
    try {
      await h.callService(p.entity.split('.')[0], 'select_option', { entity_id: p.entity, option: art });
      this._toast(
        this._erfuellt(art, status)
          ? `${name} bekommt jetzt eine Nachricht: Das Warmwasser reicht zum ${art}.`
          : `${name} bekommt Bescheid, sobald es zum ${art} reicht${um ? ` (ca. ${uhr(Date.parse(um))} Uhr)` : ''}.`
      );
    } catch (err) {
      this._toast(`Konnte nicht gespeichert werden: ${(err && err.message) || err}`);
    }
  }

  async _loeschen(entity) {
    if (!entity) return;
    try {
      await this._hass.callService(entity.split('.')[0], 'select_option', { entity_id: entity, option: 'Aus' });
      this._toast('Erinnerung gelöscht.');
    } catch (err) {
      this._toast(`Konnte nicht gelöscht werden: ${(err && err.message) || err}`);
    }
  }

  _mehrInfo(entityId) {
    if (!entityId) return;
    this.dispatchEvent(new CustomEvent('hass-more-info', { detail: { entityId }, bubbles: true, composed: true }));
  }

  _toast(message) {
    this.dispatchEvent(new CustomEvent('hass-notification', { detail: { message }, bubbles: true, composed: true }));
  }
}

if (!customElements.get('warmwasser-karte')) customElements.define('warmwasser-karte', WarmwasserKarte);
window.customCards = window.customCards || [];
if (!window.customCards.some((k) => k.type === 'warmwasser-karte')) {
  window.customCards.push({
    type: 'warmwasser-karte',
    name: 'Warmwasser-Karte',
    description: 'Speichertemperatur mit Ampel, Prognose, „Reicht für …“, Nachheizen und „Bescheid geben“',
    preview: false,
  });
}
console.info(`%c WARMWASSER-KARTE %c ${VERSION} `, 'color:#fff;background:#2a78d6;border-radius:3px 0 0 3px', 'color:#2a78d6;background:#e8f0fb;border-radius:0 3px 3px 0');
