/*
 * Warmwasser-Fortschritt – Fortschrittsbalken als Zeile für eine Entities-Karte
 * Version 1.4.0 · 05.12.2026
 *
 * Solange aufgeheizt wird, zeigt die Zeile einen Balken von der Speichertemperatur beim Start bis
 * zum Ziel, seit wann es läuft, wie lange es voraussichtlich noch braucht und wann es ungefähr
 * fertig ist. Kommt der Speicher kaum voran, steht das dabei. Mit „Abbrechen“ (und Rückfrage)
 * lässt es sich von Hand beenden. Gehört zur Integration „Warmwasser-Infokarten“, die die Karte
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
 * Quelle: https://github.com/bryce2071/peBs-ha-warmwasser-infokarten (MIT-Lizenz)
 */

const VERSION = '1.15.1';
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

// ------------------------------------------------------------------ Felder im Karten-Editor (gleich in allen peBs-Karten)
// Macht alle Einstellungen einer Karte im Editor von Home Assistant als Felder änderbar, ohne Code. Karten geben
// PebsFelder.form([...]) in getConfigForm() zurück, Zeilen einer Entitäten-Karte PebsFelder.element([...]) in getConfigElement()
// (dort kennt Home Assistant getConfigForm nicht). Lange Listen immer ans Ende, Überschriften und Farben nach oben.
// Keine Listen in Listen: Home Assistant öffnet je Eintrag ein Fenster, ein zweites darin geht nicht zuverlässig.
class PebsFelder {
  static feld(name, label, selector, hilfe = "", mehr = {}) { return { name, label, selector, hilfe, ...mehr }; }
  static text(name, label, hilfe, mehr) { return PebsFelder.feld(name, label, { text: {} }, hilfe, mehr); }
  static langtext(name, label, hilfe) { return PebsFelder.feld(name, label, { text: { multiline: true } }, hilfe); }
  static texte(name, label, hilfe) { return PebsFelder.feld(name, label, { text: { multiple: true } }, hilfe); }
  static zahl(name, label, min, max, einheit, hilfe, step = 1) {
    return PebsFelder.feld(name, label, { number: { min, max, step, mode: "box", ...(einheit ? { unit_of_measurement: einheit } : {}) } }, hilfe);
  }
  static schalter(name, label, hilfe) { return PebsFelder.feld(name, label, { boolean: {} }, hilfe); }
  static symbol(name, label) { return PebsFelder.feld(name, label, { icon: {} }); }
  static entitaet(name, label, domain, hilfe, mehr) {
    return PebsFelder.feld(name, label, { entity: domain ? { filter: { domain } } : {} }, hilfe, mehr);
  }
  static wahl(name, label, werte, hilfe, mehr = {}) {
    return PebsFelder.feld(name, label, { select: { mode: "dropdown", options: werte.map(([value, text]) => ({ value: String(value), label: text })), ...mehr } }, hilfe);
  }
  static liste(name, label, titel, zweite, felder, hilfe) {
    const fields = Object.fromEntries(felder.map((f) => [f.name, { label: f.label, selector: f.selector, ...(f.required ? { required: true } : {}) }]));
    return PebsFelder.feld(name, label, { object: { multiple: true, label_field: titel, ...(zweite ? { description_field: zweite } : {}), fields } }, hilfe);
  }
  // Aufklappbare Gruppe; mit name liegen die Werte darin unter diesem Namen, sonst direkt in der Karte
  static gruppe(name, title, icon, schema, offen = false) {
    return { name: name || title, type: "expandable", title, icon, expanded: offen, schema, ...(name ? {} : { flatten: true }) };
  }
  static form(schema) {
    return { schema, computeLabel: (s) => s.label || s.title || s.name, computeHelper: (s) => s.hilfe || "" };
  }
  // Geleerte Felder kommen als undefined – sie sollen den Standard der Karte nicht überschreiben
  static sauber(c) { return Object.fromEntries(Object.entries(c || {}).filter(([, w]) => w !== undefined && w !== null)); }
  static element(schema) {
    if (!customElements.get("pebs-felder-editor")) customElements.define("pebs-felder-editor", class extends HTMLElement {
      set hass(h) { this._h = h; if (this._f) this._f.hass = h; }
      setConfig(c) {
        this._c = c;
        if (!this._f) {
          const f = (this._f = document.createElement("ha-form"));
          Object.assign(f, this.felder);
          f.addEventListener("value-changed", (ev) => {
            ev.stopPropagation();
            this._c = { ...this._c, ...ev.detail.value };
            for (const k of Object.keys(this._c)) if (this._c[k] === undefined) delete this._c[k];
            f.data = this._c;
            this.dispatchEvent(new CustomEvent("config-changed", { detail: { config: this._c }, bubbles: true, composed: true }));
          });
          this.appendChild(f);
        }
        this._f.hass = this._h;
        this._f.data = c;
      }
    });
    const e = document.createElement("pebs-felder-editor");
    e.felder = PebsFelder.form(schema);
    return e;
  }
}
// ------------------------------------------------------------------ Ende „Felder im Karten-Editor“

class WarmwasserFortschritt extends HTMLElement {
  static getConfigElement() {
    const F = PebsFelder;
    return F.element([
      F.text("titel", "Überschrift", "Leer = „Nachheizen“."),
      F.entitaet("skript", "Läuft, solange dieses Skript läuft", "script", "Leer = das Nachheizen der Integration."),
      F.text("ziel", "Zieltemperatur", "Zahl wie 59.5 (mit Punkt) oder eine Entität. Leer = Ziel des Nachheizens."),
      F.entitaet("abbrechen", "Skript für „Abbrechen“", "script", "Leer = Nachheizen beenden."),
      F.zahl("abbruch_stunden", "Läuft höchstens so lange", 0, 24, "h", "", 0.5),
      F.schalter("auto_abbruch", "Bricht von selbst ab, wenn es kaum vorangeht", "Ändert nur den Hinweistext. Das Abbrechen selbst macht die Automation."),
      F.gruppe("", "Winter-Aufheizung", "mdi:snowflake", [
        F.entitaet("winter", "Winter-Modus, solange diese Entität an ist", ["input_boolean", "binary_sensor", "switch"]),
        F.text("winter_titel", "Überschrift im Winter-Modus"),
      ]),
      F.gruppe("", "Messwerte (meist leer lassen)", "mdi:thermometer", [
        F.entitaet("aussen", "Außentemperatur", "sensor"),
        F.entitaet("temperatur", "Speichertemperatur", "sensor", "Leer = aus der Integration."),
        F.entitaet("status", "Status-Sensor", "sensor", "Leer = sensor.warmwasser_status."),
      ]),
    ]);
  }

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    PebsPosition.anbinden(this.shadowRoot);
    this._mk = new PebsMarkieren(this.shadowRoot);
    this._lauf = { ms: null, punkte: null, geladen: 0, id: null };
    this._laedt = false;
    this._klickDran = false;
    this._frageBis = 0;
  }

  setConfig(config) {
    const cfg = PebsFelder.sauber(config);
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
    if (this._mk.halten(() => this._render())) return;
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
