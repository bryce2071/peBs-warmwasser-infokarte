/*
 * WP-Temperaturlog – Vorlauf und Rücklauf der Wärmepumpe als Liste
 *
 * Zeigt je Tag und Lauf (Heizung bzw. Warmwasser), mit welcher Temperatur das Heizungswasser die Wärmepumpe verlassen
 * hat und mit welcher es zurückkam. Die Werte kommen aus dem Verlauf, den Home Assistant ohnehin aufzeichnet – es wird
 * nichts zusätzlich gespeichert, und das Log reicht so weit zurück wie der Verlauf (Standard: 10 Tage).
 * Gehört zur Integration „Warmwasser-Infokarten“, die die Karte selbst lädt.
 *
 *   type: custom:pebs-wp-temperaturlog
 *   vorlauf: sensor.…          Pflicht: Vorlauf der Wärmepumpe (geht raus)
 *   ruecklauf: sensor.…        Pflicht: Rücklauf der Wärmepumpe (kommt zurück)
 *   heizung: binary_sensor.…   Pumpe für den Heizungs-Puffer (an = Heizung wird versorgt)
 *   warmwasser: binary_sensor.…  Pumpe für den Warmwasserspeicher (an = Warmwasser wird gemacht)
 *   abtauen: binary_sensor.…   optional, Abtauen wird markiert und zählt nicht im Durchschnitt
 *   puffer: sensor.…           optional, Temperatur im Heizungs-Puffer
 *   speicher: sensor.…         optional, Temperatur im Warmwasserspeicher
 *   titel: Vorlauf & Rücklauf
 *   minuten: 10                Abstand der Zeilen (5, 10, 30, 60) – in der Karte umschaltbar
 *   tage: 10                   so viele Tage anbieten
 */
const VERSION = '1.15.1';
const MIN = 60000;
const SCHRITTE = [5, 10, 30, 60];
const LUECKE_MIN = 10; // Unterbrechungen bis dahin (Neustart, Umschalten der Pumpe) teilen einen Lauf nicht
const ANLAUF_MIN = 5; // die ersten Minuten zählen nicht im Durchschnitt (Rohre müssen erst warm werden)
const NEU_LADEN_MIN = 5;
const TAGE_ZUERST = 3; // ältere Tage erst nach „Weitere Tage zeigen“
const MERKER = 'pebs-wp-temperaturlog';
const ARTEN = {
  heizung: { name: 'Heizung', icon: 'mdi:radiator', behaelter: 'Puffer' },
  warmwasser: { name: 'Warmwasser', icon: 'mdi:water-boiler', behaelter: 'Speicher' },
};

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (x) => {
  const n = x === '' || x == null ? NaN : Number(x);
  return Number.isFinite(n) ? n : null;
};
const grad = (x) => (x == null ? '–' : `${x.toFixed(1).replace('.', ',')}°`);
const uhr = (ms) => new Date(ms).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
const dauer = (ms) => {
  const min = Math.round(ms / MIN);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
};
const tagStart = (vor) => {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - vor).getTime();
};
const tagName = (ms, vor) => {
  const datum = new Date(ms).toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' });
  return vor === 0 ? `Heute, ${datum}` : vor === 1 ? `Gestern, ${datum}` : datum;
};

// ---------- Rechnen (ohne Anzeige, siehe tests/wp-temperaturlog.test.cjs) ----------

// Verlauf einer Entität → [{ t, w }] aufsteigend; w = Zustand als Text
const punkte = (roh) =>
  (roh || [])
    .map((p) => ({ t: (p.lu ?? p.lc) * 1000, w: p.s }))
    .filter((p) => Number.isFinite(p.t))
    .sort((a, b) => a.t - b.t);

// Zeiten, in denen die Entität „on“ war, zugeschnitten auf von … bis
function anZeiten(pkt, von, bis) {
  const aus = [];
  pkt.forEach((p, i) => {
    if (p.w !== 'on') return;
    const a = Math.max(p.t, von);
    const b = Math.min(i + 1 < pkt.length ? pkt[i + 1].t : bis, bis);
    if (b <= a) return;
    const letzte = aus[aus.length - 1];
    if (letzte && letzte.b === a) letzte.b = b;
    else aus.push({ a, b });
  });
  return aus;
}

// zeitgewichtetes Mittel zwischen a und b, ohne die Zeiten in ohne; null, wenn es keinen Wert gibt
function mittel(pkt, a, b, ohne = []) {
  let summe = 0;
  let zeit = 0;
  for (let i = 0; i < pkt.length; i += 1) {
    const x = Math.max(pkt[i].t, a);
    const y = Math.min(i + 1 < pkt.length ? pkt[i + 1].t : b, b);
    const w = num(pkt[i].w);
    if (y <= x || w == null) continue;
    let d = y - x;
    for (const o of ohne) d -= Math.max(0, Math.min(y, o.b) - Math.max(x, o.a));
    if (d <= 0) continue;
    summe += w * d;
    zeit += d;
  }
  return zeit ? summe / zeit : null;
}

// Läufe eines Tags, älteste zuerst: [{ art, a, b, vor, rueck, abtauen }]
function laeufe(daten, von, bis) {
  const alle = ['heizung', 'warmwasser']
    .flatMap((art) => anZeiten(daten[art] || [], von, bis).map((z) => ({ art, ...z })))
    .sort((x, y) => x.a - y.a);
  const verbinden = (teile) =>
    teile.reduce((liste, z) => {
      const l = liste[liste.length - 1];
      if (l && l.art === z.art && z.a - l.b <= LUECKE_MIN * MIN) l.b = Math.max(l.b, z.b);
      else liste.push({ ...z });
      return liste;
    }, []);
  // Kurzes Umschalten (unter 2 min) fällt weg, danach gehören die Teile davor und dahinter wieder zusammen
  const liste = verbinden(verbinden(alle).filter((l) => l.b - l.a >= 2 * MIN));
  const abtau = anZeiten(daten.abtauen || [], von, bis);
  return liste.map((l) => {
    const eis = abtau.filter((e) => e.a < l.b && e.b > l.a);
    const a = l.b - l.a > 2 * ANLAUF_MIN * MIN ? l.a + ANLAUF_MIN * MIN : l.a;
    return { ...l, vor: mittel(daten.vorlauf, a, l.b, eis), rueck: mittel(daten.ruecklauf, a, l.b, eis), abtauen: eis };
  });
}

// Zeilen eines Laufs im Raster (Uhrzeit = Anfang des Abschnitts), älteste zuerst
function zeilen(lauf, daten, von, minuten) {
  const s = minuten * MIN;
  const behaelter = lauf.art === 'warmwasser' ? daten.speicher : daten.puffer;
  const aus = [];
  for (let t = von + Math.floor((lauf.a - von) / s) * s; t < lauf.b; t += s) {
    const a = Math.max(t, lauf.a);
    const b = Math.min(t + s, lauf.b);
    if (b - a < MIN && aus.length) continue; // Rest unter einer Minute
    aus.push({
      t: a,
      vor: mittel(daten.vorlauf, a, b),
      rueck: mittel(daten.ruecklauf, a, b),
      behaelter: mittel(behaelter || [], a, b),
      abtauen: lauf.abtauen.some((e) => e.a < b && e.b > a),
    });
  }
  return aus;
}

const STIL = `
:host { --wl-raus: #e0673a; --wl-rein: #2a78d6; display: block; }
ha-card { padding: 14px 14px 12px; display: flex; flex-direction: column; gap: 10px; }
button { font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; text-align: left; }
button:focus-visible, summary:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 2px; border-radius: 6px; }
.kopf { display: flex; align-items: center; gap: 8px; font-size: 16px; font-weight: 500; }
.kopf ha-icon { color: var(--wl-raus); }
.raus { color: var(--wl-raus); font-weight: 600; } .rein { color: var(--wl-rein); font-weight: 600; }
.klein { font-size: 12px; color: var(--secondary-text-color); }
.jetzt { display: grid; grid-template-columns: 1fr auto 1fr auto; gap: 2px 10px; align-items: center; padding: 10px 12px;
  border-radius: 12px; background: var(--secondary-background-color); }
.jetzt b { display: block; font-size: 22px; line-height: 1.2; } .jetzt .was { grid-column: 1 / -1; }
.jetzt .pfeil { color: var(--secondary-text-color); } .jetzt .diff { text-align: right; }
.jetzt.aus b { color: var(--secondary-text-color); }
.wahl { display: flex; flex-wrap: wrap; gap: 6px 14px; }
.gruppe { display: inline-flex; border: 1px solid var(--divider-color); border-radius: 16px; overflow: hidden; }
.gruppe button { padding: 6px 11px; font-size: 13px; min-height: 32px; box-sizing: border-box; }
.gruppe button[aria-pressed=true] { background: var(--primary-color); color: var(--text-primary-color, #fff); }
.tag { border: 1px solid var(--divider-color); border-radius: 12px; overflow: hidden; }
.tagkopf { display: flex; width: 100%; box-sizing: border-box; align-items: center; gap: 8px; padding: 10px 12px; font-weight: 600;
  background: var(--secondary-background-color); }
.dreh { margin-left: auto; flex: none; --mdc-icon-size: 20px; color: var(--secondary-text-color); transition: transform .2s; }
[aria-expanded=true] > .dreh { transform: rotate(180deg); }
.inhalt { padding: 8px; display: flex; flex-direction: column; gap: 6px; }
.lauf { border-left: 4px solid var(--farbe); border-radius: 8px; background: color-mix(in srgb, var(--farbe) 8%, transparent); }
.lauf.heizung { --farbe: var(--wl-raus); } .lauf.warmwasser { --farbe: #1d9a8a; }
.laufkopf { display: grid; grid-template-columns: auto 1fr auto; width: 100%; box-sizing: border-box; gap: 0 8px; align-items: center; padding: 8px 10px; }
.laufkopf > ha-icon:first-child { color: var(--farbe); }
.laufkopf .t { font-size: 14px; } .laufkopf .t b { font-weight: 600; }
.pause { font-size: 12px; color: var(--secondary-text-color); display: flex; align-items: center; gap: 8px; padding: 0 4px; }
.pause::before, .pause::after { content: ""; flex: 1; border-top: 1px dashed var(--divider-color); }
table { width: 100%; border-collapse: collapse; font-size: 14px; font-variant-numeric: tabular-nums; }
th { font-size: 11px; font-weight: 500; color: var(--secondary-text-color); padding: 2px 6px; }
td { padding: 5px 6px; } th, td { text-align: right; } th:first-child, td:first-child { text-align: left; padding-left: 12px; }
tr.stunde td { border-top: 1px solid var(--divider-color); }
tr.eis td { opacity: .75; } td ha-icon { --mdc-icon-size: 15px; color: var(--info-color, #2a78d6); vertical-align: -2px; }
.zu { display: block; width: 100%; text-align: center; color: var(--primary-color); font-size: 13px; padding: 7px 0; }
.leer { font-size: 13px; color: var(--secondary-text-color); padding: 6px 4px; }
.fehler { color: var(--error-color); font-size: 13px; }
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

class PebsWpTemperaturlog extends HTMLElement {
  static getConfigForm() {
    const F = PebsFelder;
    return F.form([
      F.text("titel", "Überschrift"),
      F.entitaet("vorlauf", "Vorlauf (geht raus)", "sensor", "", { required: true }),
      F.entitaet("ruecklauf", "Rücklauf (kommt zurück)", "sensor", "", { required: true }),
      F.entitaet("heizung", "Pumpe für die Heizung", "binary_sensor", "An = Heizung wird versorgt."),
      F.entitaet("warmwasser", "Pumpe für Warmwasser", "binary_sensor", "An = Warmwasser wird gemacht."),
      F.entitaet("abtauen", "Abtauen", "binary_sensor", "Wird markiert und zählt nicht im Durchschnitt."),
      F.entitaet("puffer", "Temperatur im Heizungs-Puffer", "sensor"),
      F.entitaet("speicher", "Temperatur im Warmwasserspeicher", "sensor"),
      F.wahl("minuten", "Abstand der Zeilen", [[5, "5 Minuten"], [10, "10 Minuten"], [30, "30 Minuten"], [60, "1 Stunde"]], "In der Karte jederzeit umschaltbar."),
      F.zahl("tage", "So viele Tage anbieten", 1, 60, "Tage"),
    ]);
  }

  static getStubConfig() {
    return { vorlauf: '', ruecklauf: '', heizung: '', warmwasser: '' };
  }

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    PebsPosition.anbinden(this.shadowRoot);
    this._mk = new PebsMarkieren(this.shadowRoot);
    this._tage = new Map(); // Tagesbeginn (ms) → { daten, bis, laedt, fehler }
    this._auf = new Set(); // aufgeklappte Tage („t<ms>“) und Läufe („l<ms>“)
    this._zu = new Set(); // der neueste Lauf ist von selbst offen, bis man ihn zuklappt
    this._art = 'alle';
    this._alleTage = false;
    this.shadowRoot.addEventListener('click', (e) => this._klick(e));
  }

  setConfig(config) {
    const c = PebsFelder.sauber(config);
    this._fehlt = ['vorlauf', 'ruecklauf'].filter((k) => !c[k]);
    this._cfg = { titel: 'Vorlauf & Rücklauf', ...c, tage: Math.min(60, Math.max(1, num(c.tage) || 10)) };
    this._ids = ['vorlauf', 'ruecklauf', 'heizung', 'warmwasser', 'abtauen', 'puffer', 'speicher'].filter((k) => c[k]);
    this._minuten = SCHRITTE.includes(num(c.minuten)) ? num(c.minuten) : 10;
    try {
      const m = JSON.parse(localStorage.getItem(MERKER) || '{}');
      if (SCHRITTE.includes(m.minuten)) this._minuten = m.minuten;
      if (m.art === 'alle' || ARTEN[m.art]) this._art = m.art;
    } catch (e) {
      /* ohne Merker */
    }
    this._tage.clear();
    this._auf = new Set([`t${tagStart(0)}`]);
    if (this._hass) this._start();
  }

  set hass(hass) {
    const alt = this._hass;
    this._hass = hass;
    if (!this._cfg) return;
    if (!alt) this._start();
    else if (this._ids.some((k) => alt.states[this._cfg[k]] !== hass.states[this._cfg[k]])) this._zeichnen();
  }

  getCardSize() {
    return 8;
  }

  connectedCallback() {
    if (!this._takt) this._takt = setInterval(() => this._nachladen(), MIN);
    if (this._hass && this._cfg) this._nachladen();
  }

  disconnectedCallback() {
    clearInterval(this._takt);
    this._takt = null;
  }

  _start() {
    if (this._fehlt.length) return this._zeichnen();
    return this._laden(tagStart(0));
  }

  // heutigen Tag alle paar Minuten neu holen; um Mitternacht kommt der neue Tag dazu
  _nachladen() {
    if (this._fehlt.length || document.hidden) return;
    const heute = tagStart(0);
    if (!this._tage.has(heute)) {
      this._tage.delete(tagStart(1)); // war bis eben „heute“ und ist noch nicht vollständig
      this._auf.add(`t${heute}`);
      if (this._auf.has(`t${tagStart(1)}`)) this._laden(tagStart(1));
      this._laden(heute);
    } else if (Date.now() - (this._tage.get(heute).bis || 0) > NEU_LADEN_MIN * MIN) this._laden(heute);
  }

  async _laden(von) {
    const tag = this._tage.get(von) || {};
    if (tag.laedt) return;
    tag.laedt = true;
    this._tage.set(von, tag);
    this._zeichnen();
    const d = new Date(von);
    const ende = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    const bis = Math.min(Date.now(), ende);
    try {
      const r = await this._hass.callWS({
        type: 'history/history_during_period',
        start_time: new Date(von).toISOString(),
        end_time: new Date(bis).toISOString(),
        entity_ids: this._ids.map((k) => this._cfg[k]),
        minimal_response: true,
        no_attributes: true,
        significant_changes_only: false,
      });
      tag.daten = { vorlauf: [], ruecklauf: [] };
      for (const k of this._ids) tag.daten[k] = punkte(r[this._cfg[k]]);
      tag.bis = bis;
      tag.fehler = null;
    } catch (e) {
      tag.fehler = e?.message || 'Verlauf nicht lesbar';
      if (von === tagStart(0)) tag.bis = tag.bis || 0;
    }
    tag.laedt = false;
    this._zeichnen();
  }

  _klick(ev) {
    const k = ev.composedPath().find((n) => n.dataset?.a);
    if (!k) return;
    const { a, w } = k.dataset;
    if (a === 'min') this._minuten = Number(w);
    if (a === 'art') this._art = w;
    if (a === 'min' || a === 'art') {
      try {
        localStorage.setItem(MERKER, JSON.stringify({ minuten: this._minuten, art: this._art }));
      } catch (e) {
        /* ohne Merker */
      }
    }
    if (a === 'tage') this._alleTage = true;
    if (a === 'auf') {
      const offen = k.dataset.offen === '1';
      if (offen) {
        this._auf.delete(w);
        this._zu.add(w);
      } else {
        this._auf.add(w);
        this._zu.delete(w);
        if (w[0] === 't' && !this._tage.get(Number(w.slice(1)))?.daten) this._laden(Number(w.slice(1)));
      }
    }
    this._zeichnen();
  }

  _zeichnen() {
    if (this._mk.halten(() => this._zeichnen())) return;
    const c = this._cfg;
    if (this._fehlt.length) {
      this.shadowRoot.innerHTML = `<style>${STIL}</style><ha-card><div class="fehler">Bitte in der Karte angeben: ${this._fehlt.join(', ')}</div></ha-card>`;
      return;
    }
    const knopf = (a, w, text, an) => `<button data-a="${a}" data-w="${w}" aria-pressed="${an}">${text}</button>`;
    const heute = this._tage.get(tagStart(0));
    const tage = Array.from({ length: this._alleTage ? c.tage : Math.min(TAGE_ZUERST, c.tage) }, (_, i) => this._tag(tagStart(i), i)).join('');
    const hk = this._hilfe();
    this.shadowRoot.innerHTML = `<style>${STIL}</style><ha-card>
      <div class="kopf"><ha-icon icon="mdi:swap-horizontal-bold"></ha-icon><span>${esc(c.titel)}</span>${hk.knopf}</div>${hk.text}
      ${this._jetzt()}
      <div class="wahl">
        <span class="gruppe" role="group" aria-label="Was zeigen">${knopf('art', 'alle', 'Alles', this._art === 'alle')}${knopf('art', 'heizung', 'Heizung', this._art === 'heizung')}${knopf('art', 'warmwasser', 'Warmwasser', this._art === 'warmwasser')}</span>
        <span class="gruppe" role="group" aria-label="Abstand der Zeilen in Minuten">${SCHRITTE.map((s) => knopf('min', s, s === 60 ? '1 h' : `${s} min`, this._minuten === s)).join('')}</span>
      </div>
      ${tage}
      ${!this._alleTage && c.tage > TAGE_ZUERST ? '<button class="zu" data-a="tage" data-pebs-weiter>Weitere Tage zeigen</button>' : ''}
      ${heute?.bis ? `<div class="klein">Zuletzt aktualisiert: ${new Date(heute.bis).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' })}, ${uhr(heute.bis)} Uhr</div>` : ''}
    </ha-card>`;
  }

  _jetzt() {
    const c = this._cfg;
    const st = (k) => (c[k] ? this._hass.states[c[k]]?.state : undefined);
    const art = st('warmwasser') === 'on' ? 'warmwasser' : st('heizung') === 'on' ? 'heizung' : null;
    const vor = num(st('vorlauf'));
    const rueck = num(st('ruecklauf'));
    const was = !art
      ? 'Gerade Pause – es fließt kein Wasser, die Rohre kühlen nur ab'
      : `Jetzt: ${ARTEN[art].name}${st('abtauen') === 'on' ? ' · taut gerade ab' : ''}`;
    return `<div class="jetzt${art ? '' : ' aus'}"><span class="was klein">${was}</span>
      <span><span class="klein">geht raus</span><b class="raus">${grad(vor)}</b></span><ha-icon class="pfeil" icon="mdi:arrow-right"></ha-icon>
      <span><span class="klein">kommt zurück</span><b class="rein">${grad(rueck)}</b></span>
      <span class="diff"><span class="klein">Unterschied</span><b>${this._diff(art ? vor : null, rueck)}</b></span></div>`;
  }

  _diff(vor, rueck) {
    if (vor == null || rueck == null) return '–';
    const d = (Math.round(vor * 10) - Math.round(rueck * 10)) / 10; // aus den gezeigten Werten, damit es aufgeht
    return `${d < 0 ? '−' : ''}${grad(Math.abs(d))}`;
  }

  _tag(von, vor) {
    const key = `t${von}`;
    const offen = this._auf.has(key);
    const kopf = `<button class="tagkopf" data-a="auf" data-w="${key}" data-offen="${offen ? 1 : 0}" aria-expanded="${offen}">${tagName(von, vor)}<ha-icon class="dreh" icon="mdi:chevron-double-down"></ha-icon></button>`;
    if (!offen) return `<div class="tag">${kopf}</div>`;
    const tag = this._tage.get(von);
    let innen;
    if (tag?.daten) innen = this._laeufe(tag, von, vor);
    else innen = tag?.fehler ? `<div class="fehler">${esc(tag.fehler)}</div>` : '<div class="leer">Wird geladen …</div>';
    return `<div class="tag">${kopf}<div class="inhalt">${innen}<button class="zu" data-a="auf" data-w="${key}" data-offen="1">Tag zuklappen</button></div></div>`;
  }

  _laeufe(tag, von, vor) {
    if (!tag.daten.vorlauf.length && !tag.daten.ruecklauf.length) return '<div class="leer">Für diesen Tag gibt es keine Aufzeichnung mehr.</div>';
    const alle = laeufe(tag.daten, von, tag.bis);
    const liste = alle.filter((l) => this._art === 'alle' || l.art === this._art).reverse();
    if (!liste.length) return '<div class="leer">An diesem Tag nicht gelaufen.</div>';
    const summe = Object.keys(ARTEN)
      .map((art) => [art, alle.filter((l) => l.art === art).reduce((s, l) => s + l.b - l.a, 0)])
      .filter(([, ms]) => ms)
      .map(([art, ms]) => `${ARTEN[art].name} ${dauer(ms)}`)
      .join(' · ');
    const teile = [`<div class="klein">Gelaufen: ${summe}</div>`];
    liste.forEach((l, i) => {
      teile.push(this._lauf(l, tag, von, vor === 0 && i === 0));
      const davor = liste[i + 1];
      if (davor && this._art === 'alle' && l.a - davor.b > LUECKE_MIN * MIN) teile.push(`<div class="pause">Pause ${dauer(l.a - davor.b)}</div>`);
    });
    return teile.join('');
  }

  _lauf(l, tag, von, neuester) {
    const key = `l${l.a}`;
    const offen = this._auf.has(key) || (neuester && !this._zu.has(key));
    const art = ARTEN[l.art];
    const laeuft = tag.bis === l.b && von === tagStart(0);
    const eis = l.abtauen.length ? ` · ${l.abtauen.length}× abgetaut` : '';
    const kopf = `<button class="laufkopf" data-a="auf" data-w="${key}" data-offen="${offen ? 1 : 0}" aria-expanded="${offen}">
      <ha-icon icon="${art.icon}"></ha-icon>
      <span class="t"><b>${art.name}</b> ${l.a === von ? '0:00' : uhr(l.a)} – ${laeuft ? 'läuft noch' : uhr(l.b)}<br>
        Ø raus <span class="raus">${grad(l.vor)}</span> → zurück <span class="rein">${grad(l.rueck)}</span><br>
        <span class="klein">${dauer(l.b - l.a)} · Unterschied ${this._diff(l.vor, l.rueck)}${eis}</span></span>
      <ha-icon class="dreh" icon="mdi:chevron-double-down"></ha-icon></button>`;
    if (!offen) return `<div class="lauf ${l.art}">${kopf}</div>`;
    const mitB = !!this._cfg[l.art === 'warmwasser' ? 'speicher' : 'puffer'];
    const reihen = zeilen(l, tag.daten, von, this._minuten).reverse();
    const stunde = (z) => (z ? new Date(z.t).getHours() : null);
    const html = reihen
      .map((z, i) => `<tr class="${i && stunde(reihen[i - 1]) !== stunde(z) ? 'stunde' : ''}${z.abtauen ? ' eis' : ''}">
        <td>${uhr(z.t)}${z.abtauen ? ' <ha-icon icon="mdi:snowflake-melt" title="Abtauen"></ha-icon>' : ''}</td><td class="raus">${grad(z.vor)}</td><td class="rein">${grad(z.rueck)}</td><td>${this._diff(z.vor, z.rueck)}</td>${mitB ? `<td>${grad(z.behaelter)}</td>` : ''}</tr>`)
      .join('');
    return `<div class="lauf ${l.art}">${kopf}<table><thead><tr><th>ab</th><th>raus</th><th>zurück</th><th>Untersch.</th>${mitB ? `<th>${art.behaelter}</th>` : ''}</tr></thead><tbody>${html}</tbody></table>
      <button class="zu" data-a="auf" data-w="${key}" data-offen="1">Lauf zuklappen</button></div>`;
  }

  _hilfe() {
    const punkteText = [
      '<b>Raus und zurück:</b> gemessen wird direkt an der Wärmepumpe – wie warm das Heizungswasser sie verlässt (Vorlauf) und wie warm es wieder ankommt (Rücklauf). Der Unterschied ist die Wärme, die unterwegs abgegeben wurde.',
      '<b>Heizung:</b> Das Wasser fließt zuerst in den Heizungs-Puffer. Von dort laufen die Heizkörper in einem eigenen Kreis; wie warm es aus den Heizkörpern zurückkommt, misst hier kein Fühler. „Puffer“ ist die Temperatur in diesem Behälter.',
      '<b>Warmwasser:</b> Auch hier kommt das Wasser zurück: Es fließt durch eine Rohrschlange im Warmwasserspeicher und heizt ihn auf. Das Wasser aus Dusche und Hahn ist davon getrennt. „Speicher“ ist die Temperatur des Warmwassers.',
      '<b>Zeilen:</b> jede Zeile ist der Durchschnitt ihres Abschnitts (Standard 10 Minuten, oben umschaltbar). Ein Strich trennt die Stunden, das Neueste steht oben.',
      '<b>Pausen</b> stehen nicht als Werte da: Ohne fließendes Wasser zeigen die Fühler nur, wie die Rohre abkühlen.',
      '<b>Abtauen</b> (Schneeflocke): Die Wärmepumpe holt sich kurz Wärme aus dem Wasser, deshalb kann es wärmer zurückkommen, als es rausgeht. Das ist normal und zählt nicht im Ø. Auch die ersten 5 Minuten eines Laufs zählen dort nicht.',
      `<b>Wie weit zurück:</b> so weit, wie Home Assistant den Verlauf aufhebt – angeboten werden ${this._cfg.tage} Tage. Heute wird alle ${NEU_LADEN_MIN} Minuten nachgeladen, die Werte ganz oben sind live.`,
    ];
    punkteText.push('<b>Kleines Fragezeichen (neu in 1.14):</b> Diese Erklärung steht hinter dem kleinen grünen Fragezeichen rechts in der Kopfzeile – Tippen öffnet sie, ein zweiter Tipp oder „Zuklappen“ schließt sie.');
    return pebsHilfeK(this, 'log', 'So funktioniert’s', `<ul>${punkteText.map((p) => `<li>${p}</li>`).join('')}</ul>`);
  }
}

if (!customElements.get('pebs-wp-temperaturlog')) customElements.define('pebs-wp-temperaturlog', PebsWpTemperaturlog);
window.customCards = window.customCards || [];
if (!window.customCards.some((k) => k.type === 'pebs-wp-temperaturlog')) {
  window.customCards.push({
    type: 'pebs-wp-temperaturlog',
    name: 'peBs WP-Temperaturlog',
    description: 'Vorlauf und Rücklauf der Wärmepumpe als Liste je Tag und Lauf (Heizung, Warmwasser)',
    preview: false,
  });
}
