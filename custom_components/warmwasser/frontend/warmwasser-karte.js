/*
 * Warmwasser-Karte – Speicher der Wärmepumpe
 * Version 1.4.0 · 05.12.2026
 *
 * Zeigt live die Speichertemperatur mit Ampel (reicht zum Baden / Duschen / zu kalt),
 * wann es voraussichtlich wieder reicht, ob es für 3 / 4 Duschen (am Wochenende auch
 * 3 Duschen + 1 Bad) reicht, „Jetzt nachheizen“, den Verlauf der letzten Stunden und
 * „Bescheid geben“ an eine auswählbare Person.
 *
 * Gehört zur Integration „Warmwasser-Infokarte“, die die Karte selbst lädt. Daten, Prognose und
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
 * bad_szenario: wochenende                             (3 Duschen + 1 Bad: wochenende / immer / nie)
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
 * Quelle: https://github.com/bryce2071/peBs-warmwasser-infokarte (MIT-Lizenz)
 */

const VERSION = '1.5.0';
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

class WarmwasserKarte extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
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
                { value: 'nie', label: 'Nie' },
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
          <div class="hilfen"></div>
        </div>
      </ha-card>`;
    const r = this.shadowRoot;
    this._karte = r.querySelector('.karte');
    this._haupt = r.querySelector('.haupt');
    this._verlaufBox = r.querySelector('.verlauf');
    this._werte = r.querySelector('.werte');
    this._tabelle = r.querySelector('.tabelle');
    this._bescheidBox = r.querySelector('.bescheid');
    this._hilfenBox = r.querySelector('.hilfen');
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

    this._haupt.innerHTML = `
      <div class="kopf"><div class="titel">${esc(c.titel)}</div>${wp}</div>
      <div class="held" role="button" tabindex="0" data-action="more-info" data-entity="${esc(c.temperatur)}" title="Verlauf der Speichertemperatur">
        <div class="zahl">${zahl(t)}<span class="einheit">°C</span></div>${pille}
      </div>
      <div class="meter" role="meter" aria-label="Speichertemperatur" aria-valuemin="${c.min}" aria-valuemax="${c.max}" aria-valuenow="${t ?? ''}" aria-valuetext="${esc(zahl(t))} °C, ${esc(s ? s.text : 'keine Daten')}">
        <div class="spur" style="background:${rgba(farbe, 0.22)}">
          <div class="fuell" style="width:${t == null ? 0 : pos(t).toFixed(2)}%;background:${farbe}"></div>${marken}
        </div>
        <div class="skala">${skala}</div>
      </div>
      <div class="eta">
        ${this._etaZeile('Duschen', du, a, c.duschen_ab)}
        ${this._etaZeile('Baden', ba, a, c.baden_ab)}
      </div>
      ${this._szenarien(a)}
      ${this._nachheizenBereich(a, t)}`;

    this._renderBescheid(st, a);
    if (this._hilfenBox) this._hilfenBox.innerHTML = this._hilfeAllgemein(a, du, ba);
  }

  // ---------- Erklärung ----------

  /* Zugeklappte Erklärung; ob offen oder zu, bleibt beim Neuzeichnen erhalten. Leere Punkte (false, '') fallen weg. */
  _hilfe(key, titel, punkte, nachsatz = '') {
    if (!this._hilfeOffen) {
      this._hilfeOffen = new Set();
      const wurzel = this.shadowRoot || this;
      // Der Klick merkt den neuen Zustand sofort (falls gleich neu gezeichnet wird), „toggle“ gleicht danach ab.
      wurzel.addEventListener('click', (ev) => {
        const d = ev.target.closest ? ev.target.closest('summary')?.parentElement : null;
        if (d?.dataset?.hilfe) { if (d.open) this._hilfeOffen.delete(d.dataset.hilfe); else this._hilfeOffen.add(d.dataset.hilfe); }
      }, true);
      wurzel.addEventListener('toggle', (ev) => {
        const d = ev.target;
        if (d?.dataset?.hilfe) { if (d.open) this._hilfeOffen.add(d.dataset.hilfe); else this._hilfeOffen.delete(d.dataset.hilfe); }
      }, true);
    }
    return `<details class="pebs-hilfe" data-hilfe="${key}"${this._hilfeOffen.has(key) ? ' open' : ''}><summary><ha-icon icon="mdi:help-circle-outline"></ha-icon><span>${titel}</span><ha-icon class="pebs-hilfe-pfeil" icon="mdi:chevron-down"></ha-icon></summary><div class="pebs-hilfe-text"><ul>${punkte.filter(Boolean).map((p) => `<li>${p}</li>`).join('')}</ul>${nachsatz ? `<p>${nachsatz}</p>` : ''}</div></details>`;
  }

  _hilfeAllgemein(a, du, ba) {
    const c = this._cfg;
    return this._hilfe('allgemein', 'Wichtig zu wissen', [
      `Aus der Temperatur im Speicher rechnet die Karte, ob das Warmwasser zum Duschen${du != null ? ` (ab ${esc(kurz(du))} °C)` : ''} oder Baden${ba != null ? ` (ab ${esc(kurz(ba))} °C)` : ''} reicht – und wenn nicht, wann wieder: aus dem Ziel der Wärmepumpe, ob sie gerade heizt, der Sperrzeit des Netzbetreibers und der Aufheizrate.`,
      'Die Schwellen änderst du, indem du die Zahlen an den Strichen unter dem Balken antippst. Ein Tipp auf die große Temperatur zeigt deren Verlauf.',
      c.szenarien !== false ? `„Reicht der Speicher für …“ rechnet mit den Annahmen der Integration (Speichergröße, Liter je Dusche und je Bad)${num(a.speicher_liter) != null ? ` – zurzeit ${esc(kurz(num(a.speicher_liter)))} l Speicher` : ''}.` : '',
      c.nachheizen !== false ? '<b>Nachheizen</b> hebt die Sollwerte der Wärmepumpe kurz so weit an, dass sie sofort startet. Ist das Ziel erreicht oder hört sie auf, kommen die normalen Werte zurück – spätestens nach 5 Stunden, auch nach einem Neustart. Jeder Knopf fragt vorher nach; der große erscheint nur, wenn Nachheizen gerade etwas bringt.' : '',
      c.bescheid !== false ? '<b>Bescheid geben</b>: Person und Duschen oder Baden wählen – sobald es reicht, kommt eine Nachricht aufs Handy. Ein Wunsch, der nicht erfüllt wird, endet nach 4 Stunden mit einer leisen Info.' : '',
      'Unter „Werte“ stehen die tiefsten und höchsten Temperaturen je Stunde.',
    ]);
  }

  // ---------- Reicht für … (Szenarien) ----------

  _sichtbareSzenarien(a) {
    const c = this._cfg;
    if (!c.szenarien || !Array.isArray(a.szenarien)) return [];
    const mitBad = c.bad_szenario === 'immer' || (c.bad_szenario === 'wochenende' && a.wochenende === true);
    return a.szenarien.filter((s) => s && (num(s.baeder) > 0 ? mitBad : true));
  }

  _szenarien(a) {
    const c = this._cfg;
    const liste = this._sichtbareSzenarien(a);
    if (!liste.length) return '';
    const mitBad = liste.some((s) => num(s.baeder) > 0);
    const teil = (entity, text) =>
      `<span role="button" tabindex="0" data-action="more-info" data-entity="${esc(entity)}" title="Annahme ändern">${esc(text)}</span>`;
    const annahme = [
      teil(c.speicher_liter, `Speicher ${kurz(num(a.speicher_liter))} l`),
      teil(c.liter_dusche, `Dusche ${kurz(num(a.liter_dusche))} l`),
      mitBad ? teil(c.liter_bad, `Bad ${kurz(num(a.liter_bad))} l`) : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const tag = mitBad && c.bad_szenario === 'wochenende' ? '<span class="tag">Wochenende</span>' : '';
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
  }

  _zeichneTabelle() {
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
