import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, useImpostazioni } from './db';
import type { Appuntamento, Cliente, FaseApp, Fascia } from './types';
import { allineaPose, fasceSalone, orarioEsteso, straordinarioDel, impegniDa, turnoOperatore, verifica } from './lib/slots';
import { hm, oggi, oraMinuti } from './lib/tempo';
import { nomeCliente } from './ui';

/** Colori ben distinti, uno per cliente del giorno (si ripetono solo oltre 16 clienti). */
const COLORI_CLIENTI = [
  '#e6194b', '#f58231', '#d4a017', '#3cb44b', '#00a6c8', '#4363d8', '#9b5de5', '#f032e6',
  '#6a9e1f', '#ff6f91', '#2a9d8f', '#a0522d', '#c1121f', '#0d3b66', '#06a77d', '#7b2cbf',
];

/** Assegna a ogni cliente del giorno un colore diverso, in ordine di primo appuntamento. */
export function coloriClienti(app: Appuntamento[]): Map<number, string> {
  const mappa = new Map<number, string>();
  for (const a of [...app].sort((x, y) => x.inizio - y.inizio))
    if (!mappa.has(a.clientId)) mappa.set(a.clientId, COLORI_CLIENTI[mappa.size % COLORI_CLIENTI.length]);
  return mappa;
}

/** Iniziali del cliente, es. "MR" per Maria Rossi. */
export const sigla = (c?: Cliente) => ((c?.nome?.[0] ?? '') + (c?.cognome?.[0] ?? '')).toUpperCase() || '?';

export const fasceTesto = (f: Fascia[]) => f.map((x) => `${hm(x.da)}–${hm(x.a)}`).join(' · ');

/** Intervalli di [da, a] non coperti dalle fasce (zone "chiuso" / fuori turno). */
function buchi(fasce: Fascia[], da: number, a: number): Fascia[] {
  const out: Fascia[] = [];
  let c = da;
  for (const f of fasce) {
    if (f.da > c) out.push({ da: c, a: Math.min(f.da, a) });
    c = Math.max(c, f.a);
  }
  if (c < a) out.push({ da: c, a });
  return out.filter((f) => f.a > f.da);
}

/** Appuntamento non ancora salvato, disegnato tratteggiato sopra l'agenda (es. quello che si sta prenotando). */
export interface Anteprima {
  fasi: FaseApp[];
  etichetta: string;
}

/**
 * Griglia di un giorno, una colonna per operatore: gli appuntamenti si trascinano per cambiare orario
 * o operatore (la modifica si salva subito, con Annulla). Usata dall'Agenda e, durante una prenotazione,
 * dalla finestra «Agenda del giorno».
 */
export default function GrigliaGiorno(p: {
  giorno: string;
  /** appuntamenti del giorno (quelli annullati non si mostrano) */
  appuntamenti: Appuntamento[];
  /** id di un appuntamento da non mostrare (quello che si sta modificando, mostrato come anteprima) */
  escludi?: number;
  anteprima?: Anteprima | null;
  /** tocco su uno spazio vuoto, all'orario sotto il dito */
  onVuoto: (inizio: number, staffId?: number) => void;
  /** tocco su un appuntamento; senza, il tocco evidenzia solo i blocchi del cliente */
  onApri?: (id: number) => void;
}) {
  const { giorno, anteprima } = p;
  const imp = useImpostazioni();
  // pixel per minuto: cresce con Altro → Dimensione testo
  const PX = 1.8 * (imp.scalaTesto ?? 1.2);
  const operatori = useLiveQuery(() => db.operatori.toArray(), []) ?? [];
  const clienti = useLiveQuery(() => db.clienti.toArray(), []) ?? [];
  const eccezioni = useLiveQuery(() => db.eccezioni.toArray(), []) ?? [];
  const radice = useRef<HTMLDivElement>(null);

  // trascinamento di una fase da un operatore all'altro
  const presa = useRef<{ a: Appuntamento; i: number; x0: number; y0: number; yRel0: number; attivo: boolean; timer: number } | null>(null);
  const saltaClick = useRef(false);
  /** dove finirebbe la fase se rilasciata ora: colonna (0 = da assegnare) e minuti di spostamento */
  const meta = useRef({ su: 0, delta: 0 });
  const [fantasma, setFantasma] = useState<{ x: number; y: number; testo: string; colore: string; su: number; inizio: number; durata: number } | null>(
    null,
  );
  // durante un trascinamento attivo il dito non deve far scorrere la pagina
  useEffect(() => {
    const ferma = (e: TouchEvent) => {
      if (presa.current?.attivo) e.preventDefault();
    };
    document.addEventListener('touchmove', ferma, { passive: false });
    return () => document.removeEventListener('touchmove', ferma);
  }, []);
  const [esito, setEsito] = useState<{ testo: string; avvisi: string[]; annulla: () => void } | null>(null);
  useEffect(() => {
    if (!esito) return;
    const t = setTimeout(() => setEsito(null), esito.avvisi.length ? 10_000 : 5_000);
    return () => clearTimeout(t);
  }, [esito]);

  // all'apertura la griglia scorre fino all'appuntamento in anteprima, se c'è
  useEffect(() => {
    const t = setTimeout(() => radice.current?.querySelector('.blocco.anteprima')?.scrollIntoView({ block: 'center', inline: 'nearest' }), 50);
    return () => clearTimeout(t);
  }, []);

  const [evidenzia, setEvidenzia] = useState<number | null>(null);
  const [adesso, setAdesso] = useState(oraMinuti());
  useEffect(() => {
    const t = setInterval(() => setAdesso(oraMinuti()), 60_000);
    return () => clearInterval(t);
  }, []);

  const lista = p.appuntamenti
    .filter((a) => a.data === giorno && a.stato !== 'annullato' && a.id !== p.escludi)
    .sort((a, b) => a.inizio - b.inizio);
  const nuove = anteprima?.fasi.filter((f) => f.durata > 0) ?? [];
  const cliente = (a: Appuntamento) => nomeCliente(clienti.find((c) => c.id === a.clientId));
  /** colonna in cui mostrare una fase: quella dell'operatore, o "Da assegnare" (null) se manca o non esiste più */
  const colonnaDi = (staffId: number | null) =>
    staffId != null && (!operatori.length || operatori.some((o) => o.id === staffId)) ? staffId : null;

  const coloreDi = coloriClienti(lista);
  const salone = fasceSalone(giorno, imp.settimana, eccezioni);
  const ecc = eccezioni.find((e) => e.data === giorno);
  const usati = new Set([...lista.flatMap((a) => a.fasi), ...nuove].map((f) => colonnaDi(f.staffId)));
  const colonne = operatori.filter((o) => o.attivo || usati.has(o.id!));
  const senzaOp = usati.has(null);

  // la griglia copre anche gli straordinari degli operatori
  const esteso = orarioEsteso(giorno, salone, operatori);
  let da = esteso.length ? esteso[0].da : 9 * 60;
  let a = esteso.length ? esteso[esteso.length - 1].a : 19 * 60;
  for (const x of lista) {
    da = Math.min(da, x.inizio);
    a = Math.max(a, x.fine);
  }
  for (const f of nuove) {
    da = Math.min(da, f.inizio);
    a = Math.max(a, f.inizio + f.durata);
  }
  da = Math.floor(da / 60) * 60;
  a = Math.ceil(a / 60) * 60;
  const ore = Array.from({ length: (a - da) / 60 }, (_, i) => da + i * 60);
  const altezza = (a - da) * PX;

  function tocco(e: MouseEvent<HTMLDivElement>, staffId?: number) {
    const y = e.clientY - e.currentTarget.getBoundingClientRect().top;
    p.onVuoto(da + Math.floor(y / PX / imp.passo) * imp.passo, staffId);
  }

  /** id dell'operatore della colonna sotto il dito (0 = "Da assegnare"), null se fuori dalla griglia */
  function colonnaSotto(x: number): number | null {
    for (const el of radice.current?.querySelectorAll<HTMLElement>('[data-staff]') ?? []) {
      const r = el.getBoundingClientRect();
      if (x >= r.left && x < r.right) return Number(el.dataset.staff);
    }
    return null;
  }

  const cimaColonne = () => radice.current?.querySelector('[data-staff]')?.getBoundingClientRect().top ?? 0;

  /**
   * Applica un trascinamento: la fase trascinata passa all'operatore `dest`,
   * e l'intero appuntamento (le fasi sono in sequenza) si sposta di `delta` minuti.
   */
  async function sposta(x: Appuntamento, i: number, dest: number | null, delta: number) {
    const prima = { fasi: x.fasi, inizio: x.inizio, fine: x.fine, reminderInviatoIl: x.reminderInviatoIl };
    const cambiaOp = dest !== x.fasi[i].staffId;
    const fasi = allineaPose(x.fasi.map((f, j) => ({ ...f, inizio: f.inizio + delta, staffId: j === i ? dest : f.staffId })));
    await db.appuntamenti.update(x.id!, {
      fasi,
      inizio: x.inizio + delta,
      fine: x.fine + delta,
      // con un nuovo orario il reminder già inviato non vale più
      ...(delta ? { reminderInviatoIl: undefined } : {}),
    });
    const pezzi = [
      delta ? `${cliente(x)} spostato alle ${hm(x.inizio + delta)}` : '',
      cambiaOp ? `${fasi[i].nome}${delta ? '' : ` di ${cliente(x)}`} → ${operatori.find((o) => o.id === dest)?.nome ?? 'da assegnare'}` : '',
    ];
    // anche l'appuntamento in anteprima occupa l'operatore: spostarci sopra un altro va segnalato
    const impegni = impegniDa(lista, x.id);
    for (const f of nuove)
      if (f.tipo === 'lavoro' && f.staffId != null) impegni.push({ staffId: f.staffId, da: f.inizio, a: f.inizio + f.durata });
    setEsito({
      testo: pezzi.filter(Boolean).join(' · '),
      avvisi: verifica({
        data: giorno,
        fasi: fasi.map((f) => ({ ...f, staffId: f.tipo === 'lavoro' ? f.staffId : null })),
        salone,
        operatori,
        impegni,
      }),
      annulla: () => {
        db.appuntamenti.update(x.id!, prima);
        setEsito(null);
      },
    });
  }

  function aggiorna(x: number, y: number, testo: string, colore: string) {
    const pr = presa.current;
    if (!pr) return;
    // vicino ai bordi la griglia scorre, per raggiungere orari non visibili
    const scroll = radice.current?.querySelector('.griglia-scroll');
    if (scroll) {
      const r = scroll.getBoundingClientRect();
      if (y < r.top + 70) scroll.scrollTop -= 14;
      else if (y > r.bottom - 40) scroll.scrollTop += 14;
    }
    const f = pr.a.fasi[pr.i];
    let delta = Math.round((y - cimaColonne() - pr.yRel0) / PX / imp.passo) * imp.passo;
    delta = Math.max(-pr.a.inizio, Math.min(24 * 60 - pr.a.fine, delta));
    // operatore bloccato: si può cambiare solo l'orario, la fase resta nella sua colonna
    const su = f.bloccato ? (f.staffId ?? 0) : (colonnaSotto(x) ?? f.staffId ?? 0);
    meta.current = { su, delta };
    setFantasma({ x, y, testo, colore, su, inizio: f.inizio + delta, durata: f.durata });
  }

  function muovi(e: PointerEvent<HTMLButtonElement>, testo: string, colore: string) {
    const pr = presa.current;
    if (!pr) return;
    if (!pr.attivo) {
      if (Math.hypot(e.clientX - pr.x0, e.clientY - pr.y0) < 10) return;
      if (e.pointerType === 'touch') {
        // col dito il trascinamento parte solo dopo una pressione prolungata: questo è uno scorrimento
        clearTimeout(pr.timer);
        presa.current = null;
        return;
      }
      pr.attivo = true;
    }
    aggiorna(e.clientX, e.clientY, testo, colore);
  }
  function rilascia() {
    const pr = presa.current;
    presa.current = null;
    setFantasma(null);
    if (!pr) return;
    clearTimeout(pr.timer);
    if (!pr.attivo) return;
    // il rilascio genera anche un click: non deve aprire l'appuntamento
    saltaClick.current = true;
    setTimeout(() => (saltaClick.current = false), 80);
    const { su, delta } = meta.current;
    const dest = pr.a.fasi[pr.i].bloccato ? pr.a.fasi[pr.i].staffId : su === 0 ? null : su;
    if (delta || dest !== pr.a.fasi[pr.i].staffId) sposta(pr.a, pr.i, dest, delta);
  }

  const blocchi = (staffId: number | null) =>
    lista.flatMap((x) =>
      x.fasi.map((f, i) => {
        if (colonnaDi(f.staffId) !== staffId || f.durata <= 0) return null;
        const colore = operatori.find((o) => o.id === staffId)?.colore ?? '#777';
        const mobile = f.tipo === 'lavoro';
        const c = clienti.find((k) => k.id === x.clientId);
        const stato = [
          fantasma && presa.current?.a.id === x.id && presa.current?.i === i && 'in-volo',
          evidenzia != null && (evidenzia === x.clientId ? 'evidenziato' : 'attenuato'),
        ]
          .filter(Boolean)
          .join(' ');
        return (
          <button
            key={`${x.id}-${i}`}
            className={`blocco ${f.tipo} ${x.stato} ${stato}${staffId == null && f.tipo === 'lavoro' ? ' senza-op' : ''}`}
            style={{
              top: (f.inizio - da) * PX,
              height: f.durata * PX - 2,
              ['--c' as string]: colore,
              ['--k' as string]: coloreDi.get(x.clientId),
            }}
            title={`${cliente(x)} · ${f.servizio} · ${f.nome} ${hm(f.inizio)}–${hm(f.inizio + f.durata)}${f.bloccato ? `
🔒 Operatore bloccato: per cambiarlo apri l'appuntamento` : ''}${x.note?.trim() ? `
Note: ${x.note.trim()}` : ''}`}
            onPointerEnter={(e) => e.pointerType === 'mouse' && setEvidenzia(x.clientId)}
            onPointerLeave={(e) => e.pointerType === 'mouse' && !presa.current && setEvidenzia(null)}
            onPointerDown={(e) => {
              // tenendo premuto si vedono subito tutti i blocchi dello stesso cliente
              setEvidenzia(x.clientId);
              if (!mobile || e.button !== 0) return;
              const testo = `${cliente(x)} · ${f.nome}`;
              const { clientX, clientY } = e;
              presa.current = { a: x, i, x0: clientX, y0: clientY, yRel0: clientY - cimaColonne(), attivo: false, timer: 0 };
              if (e.pointerType === 'touch')
                presa.current.timer = window.setTimeout(() => {
                  if (!presa.current) return;
                  presa.current.attivo = true;
                  navigator.vibrate?.(25);
                  aggiorna(clientX, clientY, testo, colore);
                }, 350);
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => muovi(e, `${cliente(x)} · ${f.nome}`, colore)}
            onPointerUp={(e) => {
              if (e.pointerType !== 'mouse') setEvidenzia(null);
              rilascia();
            }}
            onPointerCancel={() => {
              clearTimeout(presa.current?.timer);
              presa.current = null;
              setFantasma(null);
              setEvidenzia(null);
            }}
            onContextMenu={(e) => e.preventDefault()}
            onClick={(e) => {
              e.stopPropagation();
              if (saltaClick.current) return;
              p.onApri?.(x.id!);
            }}
          >
            <b className="blocco-cliente">
              <i className="sigla" aria-hidden>
                {sigla(c)}
              </i>
              {f.bloccato && (
                <i className="lucchetto-blocco" aria-label="Operatore bloccato">
                  🔒
                </i>
              )}
              {/* subito dopo la sigla, così resta visibile anche nei blocchi stretti */}
              {x.note?.trim() && (
                <i className="segno-note" aria-label="Appuntamento con note">
                  !
                </i>
              )}
              <span className="blocco-nome">{cliente(x)}</span>
            </b>
            <span className="blocco-servizio">{f.servizio}</span>
            <span>
              {f.tipo === 'posa' ? 'posa' : f.nome} · {hm(f.inizio)}–{hm(f.inizio + f.durata)}
            </span>
          </button>
        );
      }),
    );
  /** fasi dell'appuntamento in anteprima, tratteggiate: non si trascinano e lasciano passare i tocchi */
  const blocchiNuovi = (staffId: number | null) =>
    nuove
      .filter((f) => colonnaDi(f.staffId) === staffId)
      .map((f, i) => (
        <div
          key={`nuovo-${i}`}
          className={`blocco anteprima ${f.tipo}`}
          style={{ top: (f.inizio - da) * PX, height: f.durata * PX - 2 }}
          title={`${anteprima!.etichetta} · ${f.servizio} · ${f.nome} ${hm(f.inizio)}–${hm(f.inizio + f.durata)}`}
        >
          <b>{anteprima!.etichetta}</b>
          <span>
            {f.tipo === 'posa' ? 'posa' : f.nome} · {hm(f.inizio)}–{hm(f.inizio + f.durata)}
          </span>
        </div>
      ));
  const bersaglio = (sid: number) => (fantasma?.su === sid ? ' bersaglio' : '');
  /** sagoma tratteggiata nel punto in cui la fase verrebbe rilasciata */
  const sagoma = (sid: number) =>
    fantasma?.su === sid && (
      <div className="sagoma" style={{ top: (fantasma.inizio - da) * PX, height: fantasma.durata * PX - 2 }}>
        {hm(fantasma.inizio)}–{hm(fantasma.inizio + fantasma.durata)}
      </div>
    );

  return (
    <div className="griglia-giorno" ref={radice}>
      {(!salone.length || ecc) && (
        <p className={esteso.length ? 'nota' : 'avviso'}>
          {salone.length
            ? `Orario speciale: ${fasceTesto(salone)}`
            : esteso.length
              ? 'Salone chiuso: lavora solo chi ha un orario straordinario'
              : 'Salone chiuso'}
          {ecc?.nota ? ` — ${ecc.nota}` : ''}
        </p>
      )}
      {!colonne.length && <p className="avviso">Nessun operatore attivo: aggiungine uno nella sezione Personale.</p>}
      <div className="griglia-scroll">
        <div className="griglia" style={{ gridTemplateColumns: `3.5rem repeat(${colonne.length + (senzaOp ? 1 : 0)}, minmax(10rem, 1fr))` }}>
          <div className="angolo" />
          {colonne.map((o) => (
            <div className="col-testa" key={o.id} style={{ borderColor: o.colore }}>
              {o.nome}
              {straordinarioDel(o, giorno) && (
                <span className="straord" title={straordinarioDel(o, giorno)!.nota || 'Orario straordinario'}>
                  ⏱ {fasceTesto(straordinarioDel(o, giorno)!.fasce) || 'riposo'}
                </span>
              )}
            </div>
          ))}
          {senzaOp && <div className="col-testa da-assegnare">⚠ Da assegnare</div>}

          <div className="col-ore" style={{ height: altezza }}>
            {ore.map((o) => (
              <span key={o} style={{ top: (o - da) * PX }}>
                {hm(o)}
              </span>
            ))}
          </div>
          {colonne.map((o) => (
            <div
              className={`col${bersaglio(o.id!)}`}
              key={o.id}
              data-staff={o.id}
              style={{ height: altezza, backgroundSize: `100% ${60 * PX}px` }}
              onClick={(e) => tocco(e, o.id)}
            >
              {buchi(turnoOperatore(o, giorno, salone), da, a).map((b) => (
                <div className="chiuso" key={b.da} style={{ top: (b.da - da) * PX, height: (b.a - b.da) * PX }} />
              ))}
              {blocchi(o.id!)}
              {blocchiNuovi(o.id!)}
              {sagoma(o.id!)}
              {giorno === oggi() && adesso > da && adesso < a && <div className="adesso" style={{ top: (adesso - da) * PX }} />}
            </div>
          ))}
          {senzaOp && (
            <div className={`col${bersaglio(0)}`} data-staff={0} style={{ height: altezza, backgroundSize: `100% ${60 * PX}px` }} onClick={(e) => tocco(e)}>
              {blocchi(null)}
              {blocchiNuovi(null)}
              {sagoma(0)}
            </div>
          )}
        </div>
      </div>
      {fantasma && (
        <div className="fantasma" style={{ left: fantasma.x, top: fantasma.y, background: fantasma.colore }}>
          {fantasma.testo} · {hm(fantasma.inizio)}
        </div>
      )}
      {esito && (
        <div className="esito" role="status">
          <div className="cresce">
            <strong>{esito.testo}</strong>
            {esito.avvisi.map((x) => (
              <div key={x}>⚠ {x}</div>
            ))}
          </div>
          <button onClick={esito.annulla}>Annulla</button>
          <button className="icona" aria-label="Chiudi" onClick={() => setEsito(null)}>
            ✕
          </button>
        </div>
      )}
    </div>
  );
}
