/*
 * Warmwasser-Fortschritt – Fortschrittsbalken als Zeile für eine Entities-Karte
 * Version 1.4.0 · 05.12.2026
 *
 * Solange aufgeheizt wird, zeigt die Zeile einen Balken von der Speichertemperatur beim Start bis
 * zum Ziel, seit wann es läuft, wie lange es voraussichtlich noch braucht und wann es ungefähr
 * fertig ist. Kommt der Speicher kaum voran, steht das dabei. Mit „Abbrechen“ (und Rückfrage)
 * lässt es sich von Hand beenden. Gehört zur Integration „Warmwasser-Infokarte“, die die Karte
 * selbst lädt.
 *
 * Ohne Angaben folgt die Zeile dem „Nachheizen“ der Integration (binary_sensor.warmwasser_nachheizen,
 * Ziel aus dessen Attribut ziel, Abbrechen über warmwasser.nachheizen_beenden). Sie kann aber auch
 * einem eigenen Skript folgen, z. B. einer Legionellen-Aufheizung, die das Nachheizen nutzt.
 *
 * Starttemperatur und Verlauf: aus dem Verlauf der Speichertemperatur seit dem Start.
 * Restzeit: Modell wie sensor.warmwasser_status
 *   Minuten von T bis Z = 500 · ln((11,6 − 0,12·T) / (11,6 − 0,12·Z)) / Korrektur
 *   Korrektur = gemessene Aufheizrate der letzten 30 min / Modellrate (die ersten 10 min nach
 *   dem Start zählen nicht, weil der Fühler beim Anlaufen erst abfällt). Bis genug gemessen ist
 *   (ca. 20 min), gilt das reine Modell bzw. das Attribut korrektur des Status-Sensors.
 *   +4 min, solange die WP noch nicht heizt.
 *
 * Winter-Modus (Option „winter“): für einen Lauf, der bei Kälte nur so weit heizt, wie die WP schafft
 * (z. B. eine Legionellen-Aufheizung im Winter). Dann zeigt die Zeile eine Schneeflocke in Blau, statt
 * Prozent und Restzeit den Anstieg seit dem Start und die zuletzt gemessene Aufheizrate, und
 * „kommt kaum voran“ ist ein ruhiger Hinweis (die WP ist am Limit) statt einer Warnung. Den Hinweis
 * „Bis zum Abbruch reicht es nicht“ gibt es im Winter-Modus nicht.
 *
 * Nur während des Laufs zeigen (Zeile in der Entities-Karte):
 *   - type: conditional
 *     conditions:
 *       - condition: state
 *         entity: binary_sensor.warmwasser_nachheizen
 *         state: "on"
 *     row:
 *       type: custom:warmwasser-fortschritt
 *
 * Optionen (alle optional, Standard in Klammern):
 *   entity:          läuft = Zeile sichtbar (binary_sensor.warmwasser_nachheizen; „skript“ geht auch)
 *   status:          sensor.warmwasser_status           Attribute wp_heizt, korrektur, quellen
 *   temperatur:      Speichertemperatur                 (aus dem Status-Sensor)
 *   kessel, sperre:  „Boiler heizt“, Sperrzeit          (aus dem Status-Sensor)
 *   aussen:          Außentemperatur                    für den Hinweis „kommt kaum voran“
 *   ziel:            Zahl oder Entität                  (Attribut ziel des Nachheizens)
 *   titel:           Nachheizen
 *   abbruch_stunden: so lange wartet der Ablauf höchstens (sonst Attribut spaetestens, 0 = aus)
 *   abbrechen:       script.… für „Abbrechen“ (sonst warmwasser.nachheizen_beenden, false = kein Knopf)
 *   auto_abbruch:    true, wenn eine Automation bei „kommt kaum voran“ von selbst abbricht
 *   winter:          Entität (an = Winter-Modus, z. B. input_boolean.…) oder true für immer
 *   winter_titel:    Winter-Aufheizung
 *
 * Beispiel Legionellen-Aufheizung per Skript:
 *   type: custom:warmwasser-fortschritt
 *   skript: script.legionellen_aufheizung
 *   abbrechen: script.legionellen_abbrechen
 *   ziel: 59.5
 *   abbruch_stunden: 3.5
 *   titel: Aufheizen auf 60 °C
 *   winter: input_boolean.legionellen_winterlauf
 *
 * Quelle: https://github.com/bryce2071/peBs-warmwasser-infokarte (MIT-Lizenz)
 */

const VERSION = '1.4.0';
const IST_ENTITAET = /^[a-z_]+\.[a-z0-9_]+$/;
const ANLAUF_MIN = 10; // die ersten Minuten nach dem Start nicht messen (Fühler fällt erst ab)
const FENSTER_MIN = 30; // Aufheizrate über höchstens so viele Minuten messen
const MESS_MIN = 10; // mindestens so lange gemessen, bevor die eigene Rate zählt
const STOCKT_AB_MIN = 40; // frühestens so lange nach dem Start „kommt kaum voran“ zeigen
const STOCKT_RATE = 1.5; // K/h – darunter kommt der Speicher kaum voran
const KEINE_RATE = 0.3; // K/h – darunter keine Restzeit mehr schätzen
const NEU_LADEN_MIN = 10; // Verlauf so oft neu laden (Lücken, z. B. App im Hintergrund)
const FRAGE_SEKUNDEN = 10; // so lange bleibt „Wirklich abbrechen?“ offen

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const num = (x) => {
  const n = parseFloat(x);
  return Number.isFinite(n) ? n : null;
};
const kurz = (x) => (x == null || !Number.isFinite(x) ? '–' : x.toFixed(1).replace('.', ','));
const uhr = (ms) => new Date(ms).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
const dauer = (min) => (min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`);
// längere Restzeiten auf 5 min runden, damit die Anzeige nicht ständig springt
const runden = (min) => (min > 20 ? Math.round(min / 5) * 5 : min);
const auf5 = (ms) => Math.round(ms / 300000) * 300000;
const grenzen = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// Modell wie in der Integration (sensor.warmwasser_status)
const modellRate = (t) => 11.6 - 0.12 * t; // K/h
function restMinuten(t, ziel, korr, heizt) {
  if (t == null || ziel == null) return null;
  if (t >= ziel) return 0;
  const a = modellRate(t);
  const b = modellRate(ziel);
  if (!(a > 0 && b > 0)) return null;
  const k = korr != null && korr > 0 ? korr : 1;
  return Math.ceil((500 * Math.log(a / b)) / k + (heizt ? 0 : 4));
}
// Wert zum Zeitpunkt x (Messwerte sind Treppenstufen: gilt bis zur nächsten Änderung)
function wertBei(punkte, x) {
  let v = null;
  for (const p of punkte) {
    if (p.t <= x) v = p.v;
    else break;
  }
  return v;
}

const STIL = `
:host { display: block; }
:host([hidden]) { display: none; }
.zeile { display: flex; align-items: flex-start; gap: 16px; color: var(--primary-text-color); }
.klick { display: flex; flex-direction: column; gap: 6px; cursor: pointer; border-radius: 8px; }
.symbol { cursor: pointer; }
.symbol { width: 40px; height: 40px; flex: none; display: grid; place-items: center; }
.symbol ha-icon { --mdc-icon-size: 24px; color: #ec835a; }
.symbol.an ha-icon { animation: glimmen 2s ease-in-out infinite; }
.symbol.ruhig ha-icon { color: var(--disabled-text-color, #898781); }
@keyframes glimmen { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }
.inhalt { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; padding: 2px 0 4px; }
.kopf { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; font-size: 14px; line-height: 1.3; }
.titel { font-weight: 500; }
.prozent { font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
.spur { position: relative; height: 10px; border-radius: 5px; background: rgba(236, 131, 90, 0.22); overflow: hidden; }
.fuell { position: absolute; left: 0; top: 0; bottom: 0; min-width: 6px; border-radius: 5px; background-color: #ec835a; transition: width 0.6s ease; }
.fuell.streifen {
  background-image: linear-gradient(-45deg, rgba(255, 255, 255, 0.28) 25%, transparent 25%, transparent 50%, rgba(255, 255, 255, 0.28) 50%, rgba(255, 255, 255, 0.28) 75%, transparent 75%, transparent);
  background-size: 20px 20px;
  animation: streifen 1s linear infinite;
}
.ruhig .fuell { background-color: var(--disabled-text-color, #898781); }
.winter .symbol.an ha-icon { color: var(--info-color, #039be5); }
.winter .spur { background: rgba(3, 155, 229, 0.22); background: color-mix(in srgb, var(--info-color, #039be5) 22%, transparent); }
.winter:not(.ruhig) .fuell { background-color: var(--info-color, #039be5); }
.spur.unbestimmt .fuell { width: 30% !important; animation: hin 1.4s ease-in-out infinite alternate; }
@keyframes streifen { from { background-position: 0 0; } to { background-position: 20px 0; } }
@keyframes hin { from { left: 0; } to { left: 70%; } }
.info { display: flex; flex-direction: column; gap: 2px; font-size: 12px; line-height: 1.35; color: var(--secondary-text-color); }
.paar { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0 12px; }
.paar .r { margin-left: auto; text-align: right; }
.paar b { font-size: 13px; font-weight: 500; color: var(--primary-text-color); }
.hinweis { font-size: 12px; line-height: 1.4; color: var(--secondary-text-color); }
.hinweis.warn { color: var(--warning-color, #c77700); }
.aktion { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; margin-top: 2px; }
.aktion span { flex: 1 1 140px; font-size: 13px; }
.los { border: 1px solid var(--primary-color); border-radius: 999px; padding: 6px 14px; min-height: 34px; background: var(--primary-color); color: var(--text-primary-color, #fff); font: inherit; font-size: 13px; font-weight: 500; cursor: pointer; }
.los.zweit { background: none; color: var(--primary-color); }
.los.stopp { border-color: var(--error-color, #db4437); background: var(--error-color, #db4437); color: #fff; }
.klick:focus-visible, .los:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 2px; }
@media (prefers-reduced-motion: reduce) {
  .symbol.an ha-icon, .fuell.streifen, .spur.unbestimmt .fuell { animation: none; }
  .fuell { transition: none; }
}
`;

class WarmwasserFortschritt extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this._lauf = { ms: null, punkte: null, geladen: 0, id: null };
    this._laedt = false;
    this._klickDran = false;
    this._frageBis = 0;
  }

  setConfig(config) {
    const cfg = config || {};
    this._roh = cfg;
    this._cfg = {
      status: 'sensor.warmwasser_status',
      titel: 'Nachheizen',
      ...cfg,
      entity: cfg.entity || cfg.skript || null,
      ziel: cfg.ziel != null && cfg.ziel !== '' ? cfg.ziel : null,
      abbruch_stunden: num(cfg.abbruch_stunden),
      auto_abbruch: cfg.auto_abbruch === true,
      winter: cfg.winter === true || (typeof cfg.winter === 'string' && IST_ENTITAET.test(cfg.winter)) ? cfg.winter : null,
      winter_titel: cfg.winter_titel || 'Winter-Aufheizung',
    };
    this._lauf = { ms: null, punkte: null, geladen: 0, id: null };
    if (this._hass) this._render();
  }

  set hass(hass) {
    const alt = this._hass;
    this._hass = hass;
    if (!this._cfg) return;
    const q = this._q();
    const tSt = hass.states[q.temperatur];
    if (alt && tSt && alt.states[q.temperatur] !== tSt) this._punktDazu(tSt);
    if (!alt || this._ids(q).some((id) => alt.states[id] !== hass.states[id])) this._render();
  }

  getCardSize() {
    return 2;
  }

  connectedCallback() {
    if (!this._takt) this._takt = setInterval(() => this._render(), 30000);
    if (this._hass && this._cfg) this._render();
  }

  disconnectedCallback() {
    clearInterval(this._takt);
    clearTimeout(this._frageTimer);
    this._takt = null;
  }

  // Entitäten: aus der Konfiguration, sonst aus den Attributen des Status-Sensors der Integration
  _q() {
    const c = this._cfg;
    const st = this._hass && this._hass.states[c.status];
    const a = (st && st.attributes) || {};
    const ent = a.entitaeten || {};
    const q = a.quellen || {};
    return {
      lauf: c.entity || ent.nachheizen || 'binary_sensor.warmwasser_nachheizen',
      temperatur: c.temperatur || q.temperatur || null,
      kessel: c.kessel || q.heizt || null,
      sperre: c.sperre || q.sperre || null,
      aussen: c.aussen || null,
    };
  }

  _ids(q) {
    const c = this._cfg;
    const ids = [q.lauf, q.temperatur, c.status, q.kessel, q.sperre].filter(Boolean);
    if (typeof c.ziel === 'string' && IST_ENTITAET.test(c.ziel)) ids.push(c.ziel);
    if (typeof c.winter === 'string') ids.push(c.winter);
    return ids;
  }

  // Winter-Modus: fest (winter: true) oder solange die angegebene Entität an ist
  _istWinter() {
    const w = this._cfg.winter;
    if (w === true) return true;
    if (typeof w !== 'string') return false;
    const st = this._hass.states[w];
    return !!st && st.state === 'on';
  }

  _zielWert(lauf, status) {
    const z = this._cfg.ziel;
    if (typeof z === 'string' && IST_ENTITAET.test(z)) {
      const st = this._hass.states[z];
      return num(st && st.state);
    }
    if (z != null) return num(z);
    const la = (lauf && lauf.attributes) || {};
    if (num(la.ziel) != null) return num(la.ziel);
    return num(status && status.attributes && status.attributes.nachheizen_ziel);
  }

  // Verlauf der Speichertemperatur seit dem Start (erster Wert = Stand beim Start)
  async _ladeVerlauf(ms, id) {
    if (!ms || !id || !this._hass || this._laedt) return;
    this._laedt = true;
    let punkte = null;
    try {
      const res = await this._hass.callWS({
        type: 'history/history_during_period',
        start_time: new Date(ms).toISOString(),
        entity_ids: [id],
        minimal_response: true,
        no_attributes: true,
        significant_changes_only: false,
        include_start_time_state: true,
      });
      punkte = ((res && res[id]) || [])
        .map((z) => ({ t: Math.max(ms, (z.lu ?? z.lc) * 1000), v: num(z.s) }))
        .filter((p) => p.v != null && Number.isFinite(p.t))
        .sort((a, b) => a.t - b.t);
    } catch (err) {
      console.warn('warmwasser-fortschritt: Verlauf konnte nicht geladen werden', err);
    }
    this._laedt = false;
    if (this._lauf.ms !== ms || this._lauf.id !== id) return;
    if (punkte && punkte.length) {
      this._lauf.punkte = punkte;
      this._lauf.geladen = Date.now();
    } else {
      this._lauf.geladen = Date.now() - (NEU_LADEN_MIN - 1) * 60000; // in einer Minute nochmal
    }
    this._render();
  }

  _punktDazu(st) {
    const L = this._lauf;
    if (!L.ms || !L.punkte) return;
    const v = num(st.state);
    if (v == null) return;
    const t = Date.parse(st.last_updated) || Date.now();
    const letzte = L.punkte[L.punkte.length - 1];
    if (letzte && t <= letzte.t) return;
    L.punkte.push({ t, v });
  }

  // gemessene Aufheizrate der letzten bis zu 30 min (ohne die Anlaufphase)
  _messung(startMs, jetzt, t) {
    const P = this._lauf.punkte;
    if (!P || !P.length || t == null) return null;
    const von = Math.max(startMs + ANLAUF_MIN * 60000, jetzt - FENSTER_MIN * 60000);
    const minuten = (jetzt - von) / 60000;
    if (minuten < MESS_MIN) return null;
    const v0 = wertBei(P, von);
    if (v0 == null) return null;
    return { anstieg: t - v0, minuten, rate: ((t - v0) / minuten) * 60, mitte: (t + v0) / 2 };
  }

  _render() {
    const h = this._hass;
    const c = this._cfg;
    if (!h || !c) return;
    const q = this._q();
    const sk = h.states[q.lauf];
    if (!sk || sk.state !== 'on') {
      this.hidden = true;
      this.shadowRoot.innerHTML = '';
      return;
    }
    this.hidden = false;

    const jetzt = Date.now();
    const sa = sk.attributes || {};
    const startMs = Date.parse(sa.last_triggered) || Date.parse(sa.seit) || Date.parse(sk.last_changed) || null;
    if (this._lauf.ms !== startMs || this._lauf.id !== q.temperatur) {
      this._lauf = { ms: startMs, punkte: null, geladen: 0, id: q.temperatur };
    }
    if (startMs && !this._laedt && jetzt - this._lauf.geladen > NEU_LADEN_MIN * 60000) this._ladeVerlauf(startMs, q.temperatur);

    const tSt = h.states[q.temperatur];
    const t = num(tSt && tSt.state);
    const stSt = h.states[c.status];
    const ziel = this._zielWert(sk, stSt);
    const a = (stSt && stSt.attributes) || {};
    const kessel = q.kessel ? h.states[q.kessel] : null;
    const sperre = q.sperre ? h.states[q.sperre] : null;
    const heizt = a.wp_heizt === true || (kessel != null && kessel.state === 'on');
    const gesperrt = !heizt && sperre != null && sperre.state === 'on';
    const fertig = t != null && ziel != null && t >= ziel;
    const winter = this._istWinter();
    const name = winter ? c.winter_titel : c.titel;

    const P = this._lauf.punkte;
    const t0 = P && P.length ? P[0].v : null;
    let anteil = null;
    if (t0 != null && t != null && ziel != null) anteil = ziel > t0 ? grenzen((t - t0) / (ziel - t0), 0, 1) : 1;
    const prozent = anteil == null ? null : Math.floor(anteil * 100 + 1e-9);

    // Restzeit: Modell, korrigiert mit der gemessenen Aufheizrate, sobald genug gemessen ist
    const m = startMs ? this._messung(startMs, jetzt, t) : null;
    let korr = num(a.korrektur) ?? 1;
    if (m && m.rate > KEINE_RATE && modellRate(m.mitte) > 0) korr = grenzen(m.rate / modellRate(m.mitte), 0.1, 3);
    const stockt = !!m && !gesperrt && !fertig && jetzt - startMs >= STOCKT_AB_MIN * 60000 && m.rate < STOCKT_RATE;
    const rest = stockt || (m && m.rate <= KEINE_RATE) ? null : restMinuten(t, ziel, korr, heizt);
    let abbruch = null;
    if (c.abbruch_stunden != null) abbruch = startMs && c.abbruch_stunden > 0 ? startMs + c.abbruch_stunden * 3600000 : null;
    else abbruch = Date.parse(sa.spaetestens) || null;
    const abbruchHinweis = () =>
      abbruch ? `<div class="hinweis warn">Bis zum Abbruch um ${esc(uhr(abbruch))} Uhr reicht es so voraussichtlich nicht.</div>` : '';

    let titel;
    if (fertig) titel = `${name} – gleich geschafft`;
    else if (winter && stockt) titel = `${name} – die WP ist am Limit`;
    else if (heizt) titel = `${name} läuft`;
    else if (gesperrt) titel = `${name} – Pause (EVU-Sperre)`;
    else titel = `${name} – WP startet gleich`;

    const temps = t0 != null ? `${kurz(t0)} → ${kurz(t)} °C` : `jetzt ${kurz(t)} °C`;
    const seit = startMs ? `seit ${uhr(startMs)} Uhr` : '';
    let restText;
    let endeText = '';
    const hinweise = [];
    if (winter) {
      // Bei Kälte wird das Ziel meist nicht erreicht: statt Restzeit den Anstieg zeigen
      restText = fertig ? 'gleich geschafft' : 'so weit die WP schafft';
      if (gesperrt) endeText = 'wartet auf das Ende der EVU-Sperre';
      else if (m) endeText = `zuletzt ${m.rate >= 0 ? '+' : ''}${kurz(m.rate)} K/h`;
      else if (heizt && startMs) endeText = `Anstieg ab ca. ${uhr(startMs + (ANLAUF_MIN + MESS_MIN) * 60000)} Uhr`;
      if (!stockt && !fertig) {
        if (c.auto_abbruch) {
          const bis = abbruch ? ` – spätestens um ${uhr(abbruch)} Uhr` : '';
          hinweise.push(`<div class="hinweis">Endet, sobald die WP nicht mehr vorankommt${esc(bis)}.</div>`);
        } else if (abbruch) {
          hinweise.push(`<div class="hinweis">Endet spätestens um ${esc(uhr(abbruch))} Uhr.</div>`);
        }
      }
    } else if (fertig) restText = 'gleich geschafft';
    else if (rest == null) restText = 'Restzeit unklar';
    else if (gesperrt) {
      restText = `danach noch ca. ${dauer(runden(rest))}`;
      endeText = 'wenn die EVU-Sperre endet';
    } else if (rest > 360) {
      restText = 'Restzeit unklar'; // mehr als 6 h – keine sinnvolle Schätzung mehr
      hinweise.push(abbruchHinweis());
    } else {
      const ende = auf5(jetzt + rest * 60000);
      restText = `noch ca. ${dauer(runden(rest))}`;
      endeText = `fertig ca. ${uhr(ende)} Uhr`;
      if (abbruch && ende > abbruch) {
        hinweise.push(abbruchHinweis());
      } else if (!m && heizt) {
        hinweise.push(`<div class="hinweis">Schätzung wird ab ca. ${esc(uhr(startMs + (ANLAUF_MIN + MESS_MIN) * 60000))} Uhr genauer.</div>`);
      }
    }
    if (stockt) {
      const aussenSt = q.aussen ? h.states[q.aussen] : null;
      const aussen = num(aussenSt && aussenSt.state);
      const plus = `${m.anstieg >= 0 ? '+' : ''}${kurz(m.anstieg)} K in ${Math.round(m.minuten)} min`;
      const draussen = aussen != null ? ` bei ${kurz(aussen)} °C draußen` : '';
      if (winter) {
        // im Winter-Modus erwartet: kein Fehler, sondern das Ende des Laufs
        const folge = c.auto_abbruch ? ' Die Aufheizung endet gleich von selbst.' : ' Mehr schafft sie heute wohl nicht.';
        hinweise.unshift(`<div class="hinweis">Kaum noch Anstieg: ${esc(plus)}${esc(draussen)}.${esc(folge)}</div>`);
      } else {
        const folge = c.auto_abbruch ? ' Bleibt es so, wird automatisch abgebrochen.' : '';
        hinweise.unshift(`<div class="hinweis warn">Kommt kaum voran: ${esc(plus)}${esc(draussen)}.${esc(folge)}</div>`);
      }
    }

    // rechts im Kopf: Prozent bis zum Ziel – im Winter-Modus der Anstieg seit dem Start
    const anstieg = t0 != null && t != null ? t - t0 : null;
    let kopfRechts = prozent != null ? `${prozent} %` : null;
    if (winter) kopfRechts = anstieg != null ? `${anstieg >= 0 ? '+' : ''}${kurz(anstieg)} K` : null;

    const breite = anteil == null ? 30 : anteil * 100;
    const ariaText = `${winter ? (kopfRechts ? `${kopfRechts}, ` : '') : prozent != null ? `${prozent} Prozent, ` : ''}${kurz(t)} °C, ${restText}`;
    const ruhig = !(heizt || fertig);
    const kannAbbrechen = this._kannAbbrechen();
    let aktion = '';
    if (kannAbbrechen && this._frageBis > jetzt) {
      aktion = `<div class="aktion" role="group" aria-label="Abbrechen bestätigen"><span>Wirklich abbrechen?</span>`
        + `<button class="los stopp" data-action="ja">Ja, abbrechen</button><button class="los zweit" data-action="nein">Nein</button></div>`;
    } else if (kannAbbrechen) {
      aktion = `<div class="aktion"><button class="los zweit" data-action="abbrechen" title="Beenden – die normalen Warmwasser-Werte gelten dann wieder">Abbrechen</button></div>`;
    }

    this.shadowRoot.innerHTML = `<style>${STIL}</style>
      <div class="zeile${ruhig ? ' ruhig' : ''}${winter ? ' winter' : ''}">
        <div class="symbol ${ruhig ? 'ruhig' : 'an'}" data-action="info"><ha-icon icon="${winter ? 'mdi:snowflake-thermometer' : 'mdi:fire'}"></ha-icon></div>
        <div class="inhalt">
          <div class="klick" role="button" tabindex="0" data-action="info" title="Verlauf der Speichertemperatur">
            <div class="kopf"><span class="titel">${esc(titel)}</span>${kopfRechts != null ? `<span class="prozent">${esc(kopfRechts)}</span>` : ''}</div>
            <div class="spur${anteil == null ? ' unbestimmt' : ''}" role="progressbar" aria-label="${esc(name)}" aria-valuemin="0" aria-valuemax="100"${
              prozent != null ? ` aria-valuenow="${prozent}"` : ''
            } aria-valuetext="${esc(ariaText)}">
              <div class="fuell${heizt ? ' streifen' : ''}" style="width:${breite.toFixed(1)}%"></div>
            </div>
            <div class="info">
              <div class="paar"><span>${esc(temps)}</span><span class="r"><b>${esc(restText)}</b></span></div>
              <div class="paar"><span>${esc(seit)}</span><span class="r">${esc(endeText)}</span></div>
            </div>
          </div>
          ${hinweise.join('')}
          ${aktion}
        </div>
      </div>`;

    if (!this._klickDran) {
      this._klickDran = true;
      this.shadowRoot.addEventListener('click', (e) => this._klick(e));
      this.shadowRoot.addEventListener('keydown', (e) => this._klick(e));
    }
  }

  _kannAbbrechen() {
    const c = this._cfg;
    if (c.abbrechen === false) return false;
    if (typeof c.abbrechen === 'string' && c.abbrechen) return !!this._hass.states[c.abbrechen];
    const d = this._hass.services && this._hass.services.warmwasser;
    return !!(d && d.nachheizen_beenden);
  }

  _klick(e) {
    const el = e.composedPath().find((x) => x && x.dataset && x.dataset.action);
    const aktion = el ? el.dataset.action : null;
    if (!aktion) return;
    if (e.type === 'keydown') {
      // Knöpfe lösen bei Enter/Leertaste selbst einen Klick aus
      if (aktion !== 'info' || (e.key !== 'Enter' && e.key !== ' ')) return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (aktion === 'info') {
      this.dispatchEvent(new CustomEvent('hass-more-info', { detail: { entityId: this._q().temperatur }, bubbles: true, composed: true }));
    } else if (aktion === 'abbrechen') {
      this._frageBis = Date.now() + FRAGE_SEKUNDEN * 1000;
      this._render();
      clearTimeout(this._frageTimer);
      this._frageTimer = setTimeout(() => this._render(), FRAGE_SEKUNDEN * 1000 + 100);
      const nein = this.shadowRoot.querySelector('[data-action="nein"]');
      if (nein && nein.focus) nein.focus();
    } else if (aktion === 'nein') {
      this._frageBis = 0;
      this._render();
    } else if (aktion === 'ja') {
      this._frageBis = 0;
      this._abbrechen();
    }
  }

  async _abbrechen() {
    this._render();
    const c = this._cfg;
    try {
      if (typeof c.abbrechen === 'string' && c.abbrechen) {
        await this._hass.callService('script', 'turn_on', { entity_id: c.abbrechen, variables: { grund: 'von Hand' } });
      } else {
        await this._hass.callService('warmwasser', 'nachheizen_beenden', { abbrechen: true });
      }
      this._toast('Wird abgebrochen – die normalen Warmwasser-Werte gelten wieder.');
    } catch (err) {
      this._toast(`Konnte nicht abbrechen: ${(err && err.message) || err}`);
    }
  }

  _toast(message) {
    this.dispatchEvent(new CustomEvent('hass-notification', { detail: { message }, bubbles: true, composed: true }));
  }
}

if (!customElements.get('warmwasser-fortschritt')) customElements.define('warmwasser-fortschritt', WarmwasserFortschritt);
console.info(
  `%c WARMWASSER-FORTSCHRITT %c ${VERSION} `,
  'color:#fff;background:#ec835a;border-radius:3px 0 0 3px',
  'color:#ec835a;background:#fdeee7;border-radius:0 3px 3px 0'
);
