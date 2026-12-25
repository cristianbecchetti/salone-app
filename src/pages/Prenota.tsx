import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, useImpostazioni } from '../db';
import type { Appuntamento, Cliente, FaseApp, Servizio, Stato, TipoFase } from '../types';
import { allineaPose, togliServizio, unisciFasiUguali, fasceSalone, orarioEsteso, impegniDa, nelleFasce, primoSlot, RIDUZIONE_MAX, trovaSlot, trovaSlotRidotti, turnoOperatore, verifica, type Slot, type SlotRidotto } from '../lib/slots';
import { dataLunga, dataNum, hm, minuti, oggi, oraMinuti, piuGiorni } from '../lib/tempo';
import { normalizzaTelefono, trovaDoppione } from '../lib/contatti';
import { inviaWhatsApp } from '../lib/whatsapp';
import { parametriAppuntamento, testoConferma } from '../lib/messaggi';
import { Modale, Ora, Pallino, nomeCliente } from '../ui';
import { SceltaData, SceltaOra, StrisciaGiorni, Telefono } from '../scelte';
import GrigliaGiorno from '../GrigliaGiorno';

export interface Pre {
  data?: string;
  inizio?: number;
  staffId?: number;
  clientId?: number;
  /** servizi già scelti (es. da un comando vocale) */
  serviceIds?: number[];
  /** testo da mettere nella ricerca del cliente (nome sentito ma non trovato) */
  cerca?: string;
  /** operatore di ogni fase dei servizi scelti, nello stesso ordine (es. taglio a uno, piega a un altro) */
  staff?: (number | null)[];
}

interface Bozza {
  serviceId: number;
  servizio: string;
  nome: string;
  tipo: TipoFase;
  durata: number;
  variabile: boolean;
  min?: number;
  max?: number;
  staffId: number | null;
  competenza?: string;
  daStorico?: boolean;
  /** la fase si può accorciare per trovare posto */
  ottimizzabile?: boolean;
  /** durata prima dell'accorciamento (solo se è stata accorciata scegliendo un orario ottimizzato) */
  base?: number;
  /** altri servizi scelti di cui questa fase fa le veci (fase con lo stesso nome, es. una sola Piega) */
  ancheDi?: number[];
  /** operatore bloccato su questa fase: la ricerca degli orari lo tiene e in agenda non si sposta su altri */
  bloccato?: boolean;
}

const STATI: [Stato, string][] = [
  ['prenotato', 'Prenotato'],
  ['completato', 'Completato'],
  ['assente', 'Non presentato'],
  ['annullato', 'Annullato'],
];

export default function Prenota({ id, pre, onFine, indietro = 'Agenda' }: { id?: number; pre?: Pre; onFine: (data?: string) => void; indietro?: string }) {
  const imp = useImpostazioni();
  const servizi = useLiveQuery(() => db.servizi.toArray(), []) ?? [];
  const operatori = useLiveQuery(() => db.operatori.toArray(), []) ?? [];
  const clienti = useLiveQuery(() => db.clienti.toArray(), []) ?? [];
  const eccezioni = useLiveQuery(() => db.eccezioni.toArray(), []) ?? [];

  const [clientId, setClientId] = useState<number | null>(pre?.clientId ?? null);
  const [cerca, setCerca] = useState(pre?.cerca ?? '');
  const [nuovo, setNuovo] = useState<{ nome: string; cognome: string; telefono: string } | null>(null);
  const [doppio, setDoppio] = useState<Cliente | null>(null);
  /** il doppione ha solo lo stesso numero: si può aggiungere comunque */
  const [doppioTel, setDoppioTel] = useState(false);
  const [bozza, setBozza] = useState<Bozza[]>([]);
  const [data, setData] = useState(pre?.data ?? oggi());
  const [inizio, setInizio] = useState<number | null>(pre?.inizio ?? null);
  const [stato, setStato] = useState<Stato>('prenotato');
  const [note, setNote] = useState('');
  /** null = segue l'impostazione dei servizi scelti */
  const [invia, setInvia] = useState<boolean | null>(null);
  // reminder: undefined = come impostato sul cliente; true/false = scelta per questo appuntamento
  const [avvisa, setAvvisa] = useState<boolean | undefined>(undefined);
  const [originale, setOriginale] = useState<Appuntamento | null>(null);
  const [tutti, setTutti] = useState(false);
  const [filtroOp, setFiltroOp] = useState(0);
  const [msg, setMsg] = useState('');
  /** finestra «Agenda del giorno»: gli appuntamenti della data scelta, col nuovo in anteprima */
  const [vediAgenda, setVediAgenda] = useState(false);

  const delGiorno = useLiveQuery(() => db.appuntamenti.where('data').equals(data).toArray(), [data]) ?? [];
  const storico =
    useLiveQuery(
      () => (clientId ? db.appuntamenti.where('clientId').equals(clientId).toArray() : Promise.resolve([] as Appuntamento[])),
      [clientId],
    ) ?? [];
  const passati = useMemo(
    () =>
      storico
        .filter((a) => a.id !== id && a.stato !== 'annullato')
        .sort((a, b) => b.data.localeCompare(a.data) || b.inizio - a.inizio),
    [storico, id],
  );

  // modifica di un appuntamento esistente
  useEffect(() => {
    if (!id) return;
    (async () => {
      const a = await db.appuntamenti.get(id);
      if (!a) return;
      const sv = await db.servizi.toArray();
      setOriginale(a);
      setClientId(a.clientId);
      setData(a.data);
      setInizio(a.inizio);
      setStato(a.stato);
      setNote(a.note);
      setAvvisa(a.avvisa);
      setBozza(
        a.fasi.map((f) => {
          const def = sv.find((s) => s.id === f.serviceId)?.fasi.find((x) => x.nome === f.nome);
          return {
            serviceId: f.serviceId,
            servizio: f.servizio,
            nome: f.nome,
            tipo: f.tipo,
            durata: f.durata,
            staffId: f.staffId,
            bloccato: f.bloccato,
            competenza: f.competenza ?? def?.competenza,
            variabile: def?.variabile ?? true,
            min: def?.min,
            max: def?.max,
            ottimizzabile: def?.ottimizzabile,
          };
        }),
      );
    })();
  }, [id]);

  const cliente = clienti.find((c) => c.id === clientId);
  const serviceIds = [...new Set(bozza.flatMap((b) => [b.serviceId, ...(b.ancheDi ?? [])]))];
  // fasi con lo stesso nome in più servizi (es. due Piega): ne resta una; "Tieni entrambe" annulla
  const [unione, setUnione] = useState<{ nomi: string[]; prima: Bozza[] } | null>(null);
  const [nonUnire, setNonUnire] = useState<string[]>([]);
  const nomeServizio = (sid: number) => servizi.find((x) => x.id === sid)?.nome ?? '';
  /** imposta le fasi unendo quelle uguali tra servizi diversi, e ricorda cosa è stato unito */
  function impostaFasi(fasi: Bozza[]) {
    const r = unisciFasiUguali(fasi, nonUnire);
    setBozza(r.fasi);
    setUnione(r.unite.length ? { nomi: r.unite, prima: fasi } : null);
  }
  const totale = bozza.reduce((s, b) => s + b.durata, 0);
  const attivi = operatori.filter((o) => o.attivo);

  function fasiDa(s: Servizio, da?: Appuntamento): Bozza[] {
    const staff = bozza.find((b) => b.tipo === 'lavoro')?.staffId ?? pre?.staffId ?? null;
    return s.fasi.map((f) => {
      const precedente = f.variabile ? da?.fasi.find((x) => x.serviceId === s.id && x.nome === f.nome)?.durata : undefined;
      return {
        serviceId: s.id!,
        servizio: s.nome,
        nome: f.nome,
        tipo: f.tipo,
        durata: precedente ?? f.durata,
        variabile: f.variabile,
        min: f.min,
        max: f.max,
        staffId: staff,
        competenza: f.competenza,
        daStorico: precedente != null && precedente !== f.durata,
        ottimizzabile: f.ottimizzabile,
      };
    });
  }
  // servizi indicati prima di aprire (es. comando vocale): si caricano una volta sola, appena disponibili
  const serviziPrecaricati = useRef(false);
  useEffect(() => {
    if (serviziPrecaricati.current || id || !pre?.serviceIds?.length || !servizi.length) return;
    serviziPrecaricati.current = true;
    const fasi = pre.serviceIds.flatMap((sid) => {
      const s = servizi.find((x) => x.id === sid);
      return s ? fasiDa(s) : [];
    });
    const perFase = pre.staff && pre.staff.length === fasi.length ? pre.staff : null;
    impostaFasi(perFase ? fasi.map((f, i) => (f.tipo === 'lavoro' && perFase[i] != null ? { ...f, staffId: perFase[i] } : f)) : fasi);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [servizi.length]);


  function toggleServizio(s: Servizio) {
    if (serviceIds.includes(s.id!)) {
      // una fase in comune con un altro servizio scelto resta, passando a quel servizio
      setBozza(togliServizio(bozza, s.id!, nomeServizio));
      setUnione(null);
    } else {
      // per le fasi variabili riparte dai tempi dell'ultima visita del cliente
      const ultima = passati.find((a) => a.fasi.some((f) => f.serviceId === s.id));
      impostaFasi([...bozza, ...fasiDa(s, ultima)]);
    }
  }

  function ripeti(a: Appuntamento) {
    const ids = [...new Set(a.fasi.map((f) => f.serviceId))];
    const nuove = ids.flatMap((sid) => {
      const s = servizi.find((x) => x.id === sid);
      return s ? fasiDa(s, a) : [];
    });
    impostaFasi(nuove);
  }

  // fasi consecutive dello stesso servizio formano un gruppo, che si può spostare in blocco
  const gruppi_servizi: { da: number; a: number }[] = [];
  bozza.forEach((b, i) => {
    const ultimo = gruppi_servizi[gruppi_servizi.length - 1];
    if (ultimo && bozza[ultimo.da].serviceId === b.serviceId) ultimo.a = i + 1;
    else gruppi_servizi.push({ da: i, a: i + 1 });
  });
  function spostaServizio(da: number, verso: -1 | 1) {
    const k = gruppi_servizi.findIndex((g) => g.da === da);
    const altro = gruppi_servizi[k + verso];
    if (k < 0 || !altro) return;
    const [primo, secondo] = verso < 0 ? [altro, gruppi_servizi[k]] : [gruppi_servizi[k], altro];
    setBozza([
      ...bozza.slice(0, primo.da),
      ...bozza.slice(secondo.da, secondo.a),
      ...bozza.slice(primo.da, primo.a),
      ...bozza.slice(secondo.a),
    ]);
  }
  function spostaFase(i: number, verso: -1 | 1) {
    if (i + verso < 0 || i + verso >= bozza.length) return;
    const nuova = [...bozza];
    [nuova[i], nuova[i + verso]] = [nuova[i + verso], nuova[i]];
    setBozza(nuova);
  }

  const cambiaDurata =(i: number, delta: number) =>
    setBozza(bozza.map((b, j) => (j === i ? { ...b, durata: Math.max(5, b.durata + delta), daStorico: false, base: undefined } : b)));

  // fasce orarie scelte (nessuna = tutto il giorno)
  const fasceOrarie = imp.fasceOrarie ?? [];
  const [fasceScelte, setFasceScelte] = useState<string[]>([]);
  const fasceAttive = fasceOrarie.filter((f) => fasceScelte.includes(f.nome) && f.a > f.da);
  const cambiaFascia = (nome: string) =>
    setFasceScelte(fasceScelte.includes(nome) ? fasceScelte.filter((n) => n !== nome) : [...fasceScelte, nome]);

  // orari in più accorciando le fasi ottimizzabili (al massimo RIDUZIONE_MAX minuti in tutto)
  const [ottimizza, setOttimizza] = useState(true);
  const haOttimizzabili = bozza.some((b) => b.ottimizzabile);
  const parametriSlot = (g: string, appuntamenti: Appuntamento[]) => {
    const salone = fasceSalone(g, imp.settimana, eccezioni);
    return {
      salone: orarioEsteso(g, salone, attivi),
      operatori: attivi.map((o) => ({ id: o.id!, turno: turnoOperatore(o, g, salone), competenze: o.competenze })),
      impegni: impegniDa(appuntamenti, id),
      passo: imp.passo,
      nonPrimaDi: g === oggi() ? oraMinuti() : 0,
      ancheSenzaSkill: tutti,
    };
  };
  const passaFiltri = (s: Slot) =>
    (!filtroOp || s.staff.includes(filtroOp)) &&
    nelleFasce(s.inizio, fasceAttive) &&
    // fasi con l'operatore bloccato: solo orari con quell'operatore
    bozza.every((b, i) => !b.bloccato || b.staffId == null || s.staff[i] === b.staffId);

  function slotDelGiorno(g: string, appuntamenti: Appuntamento[]): Slot[] {
    return trovaSlot({ fasi: bozza, ...parametriSlot(g, appuntamenti) }).filter(passaFiltri);
  }
  /** orari che si liberano solo accorciando: le riduzioni partono sempre dalle durate di partenza */
  function slotRidottiDelGiorno(g: string, appuntamenti: Appuntamento[], normali: Slot[]): SlotRidotto[] {
    if (!ottimizza || !haOttimizzabili) return [];
    const fasi = bozza.map((b) => ({ ...b, durata: b.base ?? b.durata }));
    return trovaSlotRidotti({ fasi, ...parametriSlot(g, appuntamenti) }, normali).filter(passaFiltri);
  }

  const salone = fasceSalone(data, imp.settimana, eccezioni);
  const chiusoIl = (d: string) => !orarioEsteso(d, fasceSalone(d, imp.settimana, eccezioni), attivi).length;
  // la striscia parte da oggi; se la data scelta è fuori, la tiene vicino al centro
  const inizioStriscia = data >= oggi() && data <= piuGiorni(oggi(), 20) ? oggi() : piuGiorni(data, -3);
  const slot = bozza.length ? slotDelGiorno(data, delGiorno) : [];
  const ridotti = bozza.length ? slotRidottiDelGiorno(data, delGiorno, slot) : [];

  /**
   * Primo appuntamento libero nelle fasce scelte: cerca sempre da oggi (anche prima del giorno mostrato),
   * entro 60 giorni; va al giorno trovato e seleziona l'orario.
   */
  // "dal giorno": il primo disponibile si cerca a partire da una data scelta invece che da oggi
  const [usaDal, setUsaDal] = useState(false);
  const [dal, setDal] = useState(() => piuGiorni(oggi(), 7));
  async function primoDisponibile() {
    setMsg('');
    const da = usaDal && dal > oggi() ? dal : oggi();
    const futuri = await db.appuntamenti.where('data').between(da, piuGiorni(da, 60), true, true).toArray();
    for (let i = 0; i <= 60; i++) {
      const g = piuGiorni(da, i);
      const delG = futuri.filter((a) => a.data === g);
      const normali = slotDelGiorno(g, delG);
      // un orario accorciato vince solo se è prima del primo orario normale dello stesso giorno
      const primoN = primoSlot(normali);
      const primoR = primoSlot(slotRidottiDelGiorno(g, delG, normali));
      const primo = primoR && (!primoN || primoR.inizio < primoN.inizio) ? primoR : primoN;
      if (primo) {
        setData(g);
        scegliSlot(primo);
        return;
      }
    }
    setMsg(
      `Nessuno slot libero ${da === oggi() ? 'nei prossimi 60 giorni' : `nei 60 giorni dal ${dataNum(da)}`}${fasceAttive.length ? ' nelle fasce scelte' : ''} con questi criteri.`,
    );
  }

  function scegliSlot(s: Slot | SlotRidotto) {
    setInizio(s.inizio);
    const durate = 'durate' in s ? s.durate : null;
    setBozza(
      bozza.map((b, i) => {
        if (!durate) return { ...b, staffId: s.staff[i] };
        const base = b.base ?? b.durata;
        return { ...b, staffId: s.staff[i], durata: durate[i], base: durate[i] !== base ? base : undefined };
      }),
    );
  }
  const sceltoSlot = (s: Slot | SlotRidotto) =>
    inizio === s.inizio &&
    bozza.every((b, i) => b.tipo !== 'lavoro' || b.staffId === s.staff[i]) &&
    (!('durate' in s) || bozza.every((b, i) => b.durata === s.durate[i]));
  /** quali fasi vengono accorciate e di quanto, es. "Piega −10′" */
  const tagliDi = (s: SlotRidotto) =>
    bozza
      .map((b, i) => ({ b, meno: (b.base ?? b.durata) - s.durate[i] }))
      .filter((x) => x.meno > 0)
      .map((x) => `${x.b.nome} −${x.meno}′`)
      .join(', ');

  // slot raggruppati per operatore, o per squadra quando le fasi vanno a operatori diversi
  const nomeOp = (sid: number | null) => operatori.find((o) => o.id === sid)?.nome ?? '?';
  type Gruppo = { chiave: string; etichetta: string; colori: string[]; misto: boolean; haSkill: boolean; lista: (Slot | SlotRidotto)[] };
  const raggruppa = (elenco: (Slot | SlotRidotto)[]) => {
  const gruppi = new Map<string, Gruppo>();
  for (const s of elenco) {
    const chiave = s.staff.join('-');
    let g = gruppi.get(chiave);
    if (!g) {
      const tratti: { sid: number; fasi: string[] }[] = [];
      s.staff.forEach((sid, i) => {
        if (sid == null) return;
        const ultimo = tratti[tratti.length - 1];
        if (ultimo?.sid === sid) ultimo.fasi.push(bozza[i].nome);
        else tratti.push({ sid, fasi: [bozza[i].nome] });
      });
      const misto = tratti.length > 1;
      g = {
        chiave,
        misto,
        haSkill: s.haSkill,
        colori: tratti.map((t) => operatori.find((o) => o.id === t.sid)?.colore ?? '#777'),
        etichetta: misto ? tratti.map((t) => `${nomeOp(t.sid)} (${t.fasi.join(' + ')})`).join(' → ') : nomeOp(tratti[0]?.sid ?? null),
        lista: [],
      };
      gruppi.set(chiave, g);
    }
    g.lista.push(s);
  }
  return [...gruppi.values()];
  };
  const tuttiGruppi = raggruppa(slot);
  const singoli = tuttiGruppi.filter((g) => !g.misto);
  const squadre = tuttiGruppi.filter((g) => g.misto);
  const gruppiRidotti = raggruppa(ridotti);
  const rigaGruppo = (g: Gruppo) => (
    <div className="slot-op" key={g.chiave}>
      <div className="riga a-capo">
        {g.colori.map((c, i) => (
          <Pallino colore={c} key={i} />
        ))}
        <strong>{g.etichetta}</strong>
        {!g.haSkill && <span className="etichetta gialla">senza skill</span>}
      </div>
      <div className="chips">
        {g.lista.map((s) =>
          'durate' in s ? (
            <button
              key={s.inizio}
              className={`chip ora ridotto${sceltoSlot(s) ? ' scelto' : ''}`}
              title={`Accorciando: ${tagliDi(s)}`}
              onClick={() => scegliSlot(s)}
            >
              {hm(s.inizio)} <small>−{s.riduzione}′</small>
            </button>
          ) : (
            <button key={s.inizio} className={`chip ora${sceltoSlot(s) ? ' scelto' : ''}`} onClick={() => scegliSlot(s)}>
              {hm(s.inizio)}
            </button>
          ),
        )}
      </div>
    </div>
  );

  // fasi con orario, come verranno salvate
  const fasi: FaseApp[] = useMemo(() => {
    if (inizio == null) return [];
    let c = inizio;
    const out = bozza.map((b) => {
      const f: FaseApp = {
        serviceId: b.serviceId,
        servizio: b.servizio,
        nome: b.nome,
        tipo: b.tipo,
        inizio: c,
        durata: b.durata,
        staffId: b.tipo === 'lavoro' ? b.staffId : null,
      };
      if (b.competenza) f.competenza = b.competenza;
      if (b.bloccato && b.tipo === 'lavoro' && b.staffId != null) f.bloccato = true;
      c += b.durata;
      return f;
    });
    // la posa viene mostrata nella colonna dell'operatore che l'ha preparata
    return allineaPose(out);
  }, [bozza, inizio]);

  const avvisi = fasi.length
    ? verifica({
        data,
        fasi: fasi.map((f) => ({ ...f, staffId: f.tipo === 'lavoro' ? f.staffId : null })),
        salone,
        operatori,
        impegni: impegniDa(delGiorno, id),
      })
    : [];
  if (fasi.length && data < oggi() && stato === 'prenotato') avvisi.push('La data scelta è già passata.');

  /** `stessoNumero` = confermato che il numero può essere uguale a quello di un altro cliente (es. familiari) */
  async function creaCliente(stessoNumero = false) {
    if (!nuovo || !(nuovo.nome.trim() || nuovo.cognome.trim())) return;
    const d = trovaDoppione(nuovo, clienti, imp.prefisso);
    if (d && (d.motivo === 'nome' || (d.motivo === 'telefono' && !stessoNumero))) {
      setDoppio(d.cliente);
      setDoppioTel(d.motivo === 'telefono');
      return;
    }
    if (
      d?.motivo === 'omonimo' &&
      !confirm(
        `In rubrica c'è già ${nomeCliente(d.cliente)} con un altro numero (${d.cliente.telefono}).\nÈ un'altra persona con lo stesso nome? Aggiungerla comunque?`,
      )
    )
      return;
    const nid = await db.clienti.add({
      nome: nuovo.nome.trim(),
      cognome: nuovo.cognome.trim(),
      telefono: normalizzaTelefono(nuovo.telefono, imp.prefisso),
      note: '',
    });
    setClientId(nid);
    setNuovo(null);
    setCerca('');
  }

  // nuovo appuntamento per un cliente bloccato: l'operatore sceglie se sbloccarlo o rinunciare
  const bloccato = !id && !!cliente?.bloccato;
  const pronto = clientId != null && inizio != null && bozza.length > 0 && !bloccato;
  // nuova prenotazione: proposto se almeno un servizio scelto lo prevede; in modifica: solo se lo si spunta
  const inviaProposto = !id && serviceIds.some((sid) => servizi.find((s) => s.id === sid)?.inviaConferma);
  const inviaConferma = !!cliente?.telefono && (invia ?? inviaProposto);
  async function salva() {
    if (!pronto) return;
    const spostato = !originale || originale.data !== data || originale.inizio !== inizio;
    const a: Appuntamento = {
      clientId: clientId!,
      data,
      inizio: inizio!,
      fine: inizio! + totale,
      fasi,
      stato,
      note,
      avvisa,
      reminderInviatoIl: spostato ? undefined : originale?.reminderInviatoIl,
    };
    if (id) a.id = id;
    a.id = await db.appuntamenti.put(a);
    // conferma spuntata dall'operatore: apre WhatsApp oppure invia direttamente (Altro → Invio WhatsApp)
    if (inviaConferma && cliente) {
      try {
        await inviaWhatsApp({
          imp,
          tipo: 'conferma',
          numero: cliente.telefono,
          testo: testoConferma(a, cliente, imp),
          parametri: parametriAppuntamento(a, cliente, imp),
          a: nomeCliente(cliente),
        });
      } catch (err) {
        alert(`Appuntamento salvato, ma la conferma non è partita.\n${err instanceof Error ? err.message : err}`);
      }
    }
    onFine(data);
  }

  async function elimina() {
    if (id && confirm('Eliminare definitivamente questo appuntamento?')) {
      await db.appuntamenti.delete(id);
      onFine(data);
    }
  }

  const q = cerca.trim().toLowerCase();
  const trovati = clienti
    .filter((c) => !q || `${c.nome} ${c.cognome} ${c.telefono}`.toLowerCase().includes(q))
    .sort((a, b) => nomeCliente(a).localeCompare(nomeCliente(b)))
    .slice(0, 8);
  const nomiServizi = (a: Appuntamento) => [...new Set(a.fasi.map((f) => f.servizio))].join(', ');

  return (
    <div className="pagina">
      {bloccato && cliente && (
        <Modale
          titolo="Cliente bloccato"
          onChiudi={() => onFine()}
          azioni={
            <>
              <button onClick={() => onFine()}>Annulla l'appuntamento</button>
              <span className="spazio" />
              <button
                className="primario"
                onClick={() => db.clienti.update(cliente.id!, { bloccato: false, motivoBlocco: undefined, bloccatoIl: undefined })}
              >
                Sblocca e prosegui
              </button>
            </>
          }
        >
          <p>
            <b>{nomeCliente(cliente)}</b> è bloccato{cliente.bloccatoIl ? ` dal ${dataNum(cliente.bloccatoIl)}` : ''}.
          </p>
          {cliente.motivoBlocco?.trim() && <p className="avviso">Motivo: {cliente.motivoBlocco.trim()}</p>}
          <p className="tenue">
            Puoi sbloccare il cliente e continuare con la prenotazione, oppure annullare l'inserimento dell'appuntamento. Per bloccarlo di
            nuovo: Clienti → scheda del cliente.
          </p>
        </Modale>
      )}
      {vediAgenda && (
        <Modale
          titolo="Agenda del giorno"
          classe="agenda-giorno"
          onChiudi={() => setVediAgenda(false)}
          azioni={
            <>
              <span className="cresce">
                {inizio == null ? (
                  <span className="tenue">Orario del nuovo appuntamento non ancora scelto.</span>
                ) : (
                  <span>
                    {id ? 'Questo appuntamento' : 'Nuovo appuntamento'}: <strong>{hm(inizio)}</strong>
                    {bozza.length > 0 && <> – <strong>{hm(inizio + totale)}</strong></>}
                  </span>
                )}
                {avvisi.map((a) => (
                  <span className="avviso-riga" key={a}>
                    ⚠ {a}
                  </span>
                ))}
              </span>
              <button className="primario" onClick={() => setVediAgenda(false)}>
                Torna alla prenotazione
              </button>
            </>
          }
        >
          <div className="riga a-capo">
            <button onClick={() => setData(piuGiorni(data, -1))} aria-label="Giorno precedente">
              ‹
            </button>
            <SceltaData valore={data} onChange={setData} label="Data dell'appuntamento" chiuso={chiusoIl} />
            <button onClick={() => setData(piuGiorni(data, 1))} aria-label="Giorno successivo">
              ›
            </button>
            <strong className="capitalizza">{dataLunga(data)}</strong>
          </div>
          <p className="tenue">
            {id ? "L'appuntamento che stai modificando" : 'Il nuovo appuntamento'} è <b>tratteggiato</b>. Tocca uno spazio vuoto per spostarlo a quell'ora e su quell'operatore.{' '}
            <b>Trascina gli altri appuntamenti</b> (sul tablet: tieni premuto un attimo) per fare posto: lo spostamento si salva subito, con Annulla.
          </p>
          <GrigliaGiorno
            giorno={data}
            appuntamenti={delGiorno}
            escludi={id}
            anteprima={fasi.length ? { fasi, etichetta: `${id ? 'In modifica' : 'Nuovo'} · ${cliente ? nomeCliente(cliente) : 'cliente da scegliere'}` } : null}
            onVuoto={(ora, staffId) => {
              setInizio(ora);
              if (staffId) setBozza(bozza.map((b) => (b.tipo === 'lavoro' ? { ...b, staffId } : b)));
            }}
          />
        </Modale>
      )}
      <header className="testata">
        <button onClick={() => onFine()}>← {indietro}</button>
        <h1>{id ? 'Modifica appuntamento' : 'Nuovo appuntamento'}</h1>
        <span className="spazio" />
        {id && (
          <button className="pericolo" onClick={elimina}>
            Elimina
          </button>
        )}
      </header>

      <div className="due-colonne">
        <div className="colonna">
          <section className="scheda">
            <h3>1 · Cliente</h3>
            {cliente ? (
              <>
                <div className="riga">
                  <div>
                    <strong>{nomeCliente(cliente)}</strong>
                    {cliente.bloccato && <span className="etichetta bloccato">🚫 bloccato</span>}
                    <div className="tenue">{cliente.telefono || 'nessun telefono'}</div>
                  </div>
                  <span className="spazio" />
                  <button className="piccolo" onClick={() => setClientId(null)}>
                    Cambia
                  </button>
                </div>
                {cliente.note && <p className="nota">{cliente.note}</p>}
                {passati.length > 0 && (
                  <div className="storico">
                    <span className="tenue">Ultime visite</span>
                    {passati.slice(0, 3).map((a) => (
                      <div className="riga" key={a.id}>
                        <span>
                          {dataNum(a.data)} · {nomiServizi(a)} <span className="tenue">({minuti(a.fine - a.inizio)})</span>
                        </span>
                        <span className="spazio" />
                        <button className="piccolo" onClick={() => ripeti(a)}>
                          Ripeti
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : nuovo ? (
              <div className="griglia-form">
                <input placeholder="Nome" value={nuovo.nome} onChange={(e) => setNuovo({ ...nuovo, nome: e.target.value })} autoFocus />
                <input placeholder="Cognome" value={nuovo.cognome} onChange={(e) => setNuovo({ ...nuovo, cognome: e.target.value })} />
                <Telefono
                  valore={nuovo.telefono}
                  prefissoBase={imp.prefisso}
                  label="cellulare"
                  placeholder="Cellulare"
                  onChange={(t) => setNuovo({ ...nuovo, telefono: t })}
                />
                {doppio && (
                  <div className="avviso">
                    <p>
                      {doppioTel ? (
                        <>
                          Il numero è già di <b>{nomeCliente(doppio)}</b>. Se è un'altra persona con lo stesso telefono (es. un familiare) puoi
                          aggiungerla comunque.
                        </>
                      ) : (
                        <>
                          <b>{nomeCliente(doppio)}</b> è già in rubrica{doppio.telefono ? ` (${doppio.telefono})` : ''}.
                        </>
                      )}
                    </p>
                    <button
                      className="primario piccolo"
                      onClick={() => {
                        setClientId(doppio.id!);
                        setNuovo(null);
                        setDoppio(null);
                        setCerca('');
                      }}
                    >
                      Usa {nomeCliente(doppio)}
                    </button>
                  </div>
                )}
                <div className="riga">
                  <button className="primario" onClick={() => creaCliente(doppioTel && !!doppio)}>
                    {doppioTel && doppio ? 'Aggiungi comunque' : 'Aggiungi cliente'}
                  </button>
                  <button
                    onClick={() => {
                      setNuovo(null);
                      setDoppio(null);
                    }}
                  >
                    Annulla
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="riga">
                  <input className="cresce" placeholder="Cerca per nome o telefono…" value={cerca} onChange={(e) => setCerca(e.target.value)} />
                  <button onClick={() => setNuovo({ nome: cerca, cognome: '', telefono: '' })}>+ Nuovo</button>
                </div>
                <div className="elenco compatto">
                  {trovati.map((c) => (
                    <button key={c.id} className="voce" onClick={() => setClientId(c.id!)}>
                      <strong>{nomeCliente(c)}</strong>
                      {c.bloccato && <span className="etichetta bloccato">🚫 bloccato</span>}
                      <span className="tenue">{c.telefono}</span>
                    </button>
                  ))}
                  {!trovati.length && <p className="tenue">Nessun cliente trovato.</p>}
                </div>
              </>
            )}
          </section>

          <section className="scheda">
            <h3>2 · Servizi</h3>
            <div className="chips">
              {servizi
                .filter((s) => s.attivo || serviceIds.includes(s.id!))
                .map((s) => (
                  <button key={s.id} className={`chip${serviceIds.includes(s.id!) ? ' scelto' : ''}`} onClick={() => toggleServizio(s)}>
                    {s.nome}
                  </button>
                ))}
            </div>
            {bozza.length > 0 && (
              <>
                <h4>
                  Tempi <span className="tenue">· totale {minuti(totale)}</span>
                </h4>
                <p className="tenue">
                  Con ✕ togli una fase che non serve, con le frecce decidi cosa fare prima. Le fasi con lo stesso nome in più servizi (es. la
                  Piega) si fanno una volta sola.
                </p>
                {unione && (
                  <div className="nota riga a-capo">
                    <span className="cresce">
                      {unione.nomi.map((n) => `«${n.trim()}»`).join(', ')} {unione.nomi.length === 1 ? 'era' : 'erano'} in più servizi: tenuta una
                      volta sola, con la durata più lunga.
                    </span>
                    <button
                      className="piccolo"
                      onClick={() => {
                        setNonUnire([...nonUnire, ...unione.nomi]);
                        setBozza(unione.prima);
                        setUnione(null);
                      }}
                    >
                      Tieni entrambe
                    </button>
                  </div>
                )}
                <div className="fasi-bozza">
                  {bozza.map((b, i) => (
                    <Fragment key={i}>
                      {gruppi_servizi.length > 1 && gruppi_servizi.some((g) => g.da === i) && (
                        <div className="gruppo-servizio">
                          <strong>{b.servizio}</strong>
                          <span className="spazio" />
                          <button className="piccolo" disabled={i === 0} onClick={() => spostaServizio(i, -1)} aria-label={`Anticipa ${b.servizio}`}>
                            ↑ prima
                          </button>
                          <button
                            className="piccolo"
                            disabled={gruppi_servizi[gruppi_servizi.length - 1].da === i}
                            onClick={() => spostaServizio(i, 1)}
                            aria-label={`Posticipa ${b.servizio}`}
                          >
                            ↓ dopo
                          </button>
                        </div>
                      )}
                    <div className={`fase-riga ${b.tipo}`}>
                      <div className="ordina">
                        <button className="icona" disabled={i === 0} onClick={() => spostaFase(i, -1)} aria-label={`Sposta su ${b.nome}`}>
                          ↑
                        </button>
                        <button className="icona" disabled={i === bozza.length - 1} onClick={() => spostaFase(i, 1)} aria-label={`Sposta giù ${b.nome}`}>
                          ↓
                        </button>
                      </div>
                      <div className="cresce">
                        <strong>{b.nome}</strong>
                        <div className="tenue">
                          {b.servizio} · {b.tipo === 'posa' ? 'posa, operatore libero' : b.competenza ? `skill ${b.competenza}` : 'lavoro'}
                          {b.variabile && b.min != null && b.max != null && ` · standard ${b.min}–${b.max}′`}
                          {b.daStorico && ' · come ultima visita'}
                          {b.ottimizzabile && b.base == null && ' · ottimizzabile ⇣'}
                          {b.ancheDi?.length ? ` · vale anche per ${b.ancheDi.map(nomeServizio).join(', ')}` : ''}
                        </div>
                        {b.base != null && b.base !== b.durata && (
                          <div className="accorciata">
                            ⇣ accorciata di {b.base - b.durata}′ (era {b.base}′){' '}
                            <button
                              className="piccolo"
                              onClick={() => setBozza(bozza.map((x, j) => (j === i ? { ...x, durata: x.base!, base: undefined } : x)))}
                            >
                              ↺ Ripristina
                            </button>
                          </div>
                        )}
                      </div>
                      {b.variabile ? (
                        <div className="stepper">
                          <button onClick={() => cambiaDurata(i, -5)} aria-label={`Riduci ${b.nome}`}>
                            −
                          </button>
                          <b>{b.durata}′</b>
                          <button onClick={() => cambiaDurata(i, 5)} aria-label={`Aumenta ${b.nome}`}>
                            +
                          </button>
                        </div>
                      ) : (
                        <b className="fisso">{b.durata}′</b>
                      )}
                      <button className="icona" onClick={() => setBozza(bozza.filter((_, j) => j !== i))} aria-label={`Togli ${b.nome} (${b.servizio})`}>
                        ✕
                      </button>
                    </div>
                    </Fragment>
                  ))}
                </div>
              </>
            )}
          </section>
        </div>

        <div className="colonna">
          <section className="scheda">
            <h3>3 · Giorno e orario</h3>
            <div className="riga a-capo">
              <button onClick={() => setData(piuGiorni(data, -1))} aria-label="Giorno precedente">
                ‹
              </button>
              <SceltaData valore={data} onChange={setData} label="Data dell'appuntamento" chiuso={chiusoIl} />
              <button onClick={() => setData(piuGiorni(data, 1))} aria-label="Giorno successivo">
                ›
              </button>
              <strong className="capitalizza">{dataLunga(data)}</strong>
              <span className="spazio" />
              <button className="piccolo" onClick={() => setVediAgenda(true)}>
                📅 Agenda del giorno
              </button>
            </div>
            <StrisciaGiorni valore={data} onChange={setData} da={inizioStriscia} chiuso={chiusoIl} />
            <div className="riga a-capo">
              <select value={filtroOp} onChange={(e) => setFiltroOp(Number(e.target.value))} aria-label="Operatore">
                <option value={0}>Qualsiasi operatore</option>
                {attivi.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.nome}
                  </option>
                ))}
              </select>
              <label className="spunta">
                <input type="checkbox" checked={tutti} onChange={(e) => setTutti(e.target.checked)} />
                anche chi non ha la skill
              </label>
              {haOttimizzabili && (
                <label className="spunta" title="Propone anche orari che si liberano accorciando le fasi ottimizzabili">
                  <input type="checkbox" checked={ottimizza} onChange={(e) => setOttimizza(e.target.checked)} />
                  accorcia le fasi ottimizzabili (max {RIDUZIONE_MAX}′)
                </label>
              )}
              <button className="primario piccolo" disabled={!bozza.length} onClick={primoDisponibile}>
                Primo disponibile{usaDal ? ` dal ${dataNum(dal > oggi() ? dal : oggi())}` : ''}
                {fasceAttive.length ? ' nelle fasce' : ''}
              </button>
            </div>
            <div className="riga a-capo">
              <label className="spunta">
                <input type="checkbox" checked={usaDal} onChange={(e) => setUsaDal(e.target.checked)} />
                Cerca il primo disponibile a partire dal giorno
              </label>
              {usaDal && <SceltaData valore={dal} min={oggi()} onChange={setDal} label="Primo disponibile a partire dal" chiuso={chiusoIl} />}
            </div>
            {fasceOrarie.length > 0 && (
              <div className="chips fasce-orarie" role="group" aria-label="Fasce orarie">
                <span className="tenue">Fasce orarie:</span>
                <button className={`chip${fasceAttive.length ? '' : ' scelto'}`} onClick={() => setFasceScelte([])}>
                  Tutto il giorno
                </button>
                {fasceOrarie.map((f) => (
                  <button
                    key={f.nome}
                    className={`chip${fasceScelte.includes(f.nome) ? ' scelto' : ''}`}
                    aria-pressed={fasceScelte.includes(f.nome)}
                    onClick={() => cambiaFascia(f.nome)}
                  >
                    {f.nome} <span className="fascia-ore">{hm(f.da)}–{hm(f.a)}</span>
                  </button>
                ))}
              </div>
            )}
            {msg && <p className="avviso">{msg}</p>}

            {!bozza.length ? (
              <p className="tenue">Scegli almeno un servizio per vedere gli orari liberi.</p>
            ) : !orarioEsteso(data, salone, attivi).length ? (
              <p className="avviso">Il salone è chiuso in questa data.</p>
            ) : !slot.length && !ridotti.length ? (
              <p className="avviso">
                {fasceAttive.length ? 'Nessuno slot libero in questo giorno nelle fasce scelte.' : 'Nessuno slot libero in questo giorno.'}
                {!tutti && ' Prova ad attivare "anche chi non ha la skill".'}
              </p>
            ) : (
              <>
                {!slot.length && <p className="avviso">Nessun orario libero con le durate standard: ecco quelli accorciando le fasi ottimizzabili.</p>}
                {singoli.map(rigaGruppo)}
                {squadre.length > 0 && (
                  <details className="squadre" open={!singoli.length}>
                    <summary>Dividendo il lavoro tra più operatori ({squadre.length})</summary>
                    {squadre.map(rigaGruppo)}
                  </details>
                )}
                {ridotti.length > 0 && (
                  <details className="squadre ridotti" open>
                    <summary>
                      ⇣ Accorciando le fasi ottimizzabili (max {RIDUZIONE_MAX}′): {ridotti.length} {ridotti.length === 1 ? 'orario' : 'orari'} in più
                    </summary>
                    <p className="tenue">Accanto all'orario c'è quanto si accorcia l'appuntamento; tieni il dito o il mouse sull'orario per vedere quali fasi.</p>
                    {gruppiRidotti.map(rigaGruppo)}
                  </details>
                )}
              </>
            )}
          </section>

          <section className="scheda">
            <h3>4 · Riepilogo</h3>
            <div className="riga a-capo">
              <span className="spunta">
                Inizio
                <SceltaOra valore={inizio} onChange={setInizio} label="Ora di inizio" passo={imp.passo} />
              </span>
              {inizio != null && bozza.length > 0 && (
                <span>
                  fine <strong>{hm(inizio + totale)}</strong>
                </span>
              )}
              <span className="tenue">Puoi cambiare a mano orario e operatori.</span>
            </div>
            {fasi.length > 0 && (
              <table className="riepilogo">
                <tbody>
                  {fasi.map((f, i) => (
                    <tr key={i} className={f.tipo}>
                      <td className="orario">
                        {hm(f.inizio)}–{hm(f.inizio + f.durata)}
                      </td>
                      <td>
                        {f.nome}
                        <div className="tenue">{f.servizio}</div>
                      </td>
                      <td>
                        {f.tipo === 'posa' ? (
                          <span className="tenue">posa · operatore libero</span>
                        ) : (
                          <span className="riga operatore-fase">
                          <button
                            className={`icona lucchetto${bozza[i].bloccato ? ' attivo' : ''}`}
                            disabled={bozza[i].staffId == null}
                            aria-pressed={!!bozza[i].bloccato}
                            aria-label={bozza[i].bloccato ? `Sblocca l'operatore di ${f.nome}` : `Blocca l'operatore di ${f.nome}`}
                            title={
                              bozza[i].staffId == null
                                ? "Scegli prima l'operatore"
                                : bozza[i].bloccato
                                  ? "Operatore bloccato: in agenda non si sposta su altri. Tocca per sbloccare"
                                  : "Blocca l'operatore su questa fase"
                            }
                            onClick={() => setBozza(bozza.map((b, j) => (j === i ? { ...b, bloccato: !b.bloccato } : b)))}
                          >
                            {bozza[i].bloccato ? '🔒' : '🔓'}
                          </button>
                          <select
                            aria-label={`Operatore per ${f.nome}`}
                            value={bozza[i].staffId ?? 0}
                            onChange={(e) =>
                              setBozza(
                                bozza.map((b, j) =>
                                  j === i ? { ...b, staffId: Number(e.target.value) || null, bloccato: Number(e.target.value) ? b.bloccato : false } : b,
                                ),
                              )
                            }
                          >
                            <option value={0}>— da assegnare —</option>
                            {operatori
                              .filter((o) => o.attivo || o.id === bozza[i].staffId)
                              .map((o) => (
                                <option key={o.id} value={o.id}>
                                  {o.nome}
                                  {!f.competenza || o.competenze.includes(f.competenza) ? '' : ' (senza skill)'}
                                </option>
                              ))}
                          </select>
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {avvisi.map((a) => (
              <p className="avviso" key={a}>
                ⚠ {a}
              </p>
            ))}
            <textarea placeholder="Note sull'appuntamento" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
            {id && (
              <div className="chips">
                {STATI.map(([s, nome]) => (
                  <button key={s} className={`chip${stato === s ? ' scelto' : ''}`} onClick={() => setStato(s)}>
                    {nome}
                  </button>
                ))}
              </div>
            )}
            <label className="spunta">
              <input
                type="checkbox"
                checked={inviaConferma}
                disabled={!cliente?.telefono}
                onChange={(e) => setInvia(e.target.checked)}
              />
              {id ? 'Invia la conferma aggiornata su WhatsApp' : 'Invia conferma su WhatsApp'}
              {cliente && !cliente.telefono && <span className="tenue">(il cliente non ha un cellulare)</span>}
            </label>
            <label className="spunta">
              <input
                type="checkbox"
                checked={avvisa ?? !!cliente?.avvisaSempre}
                onChange={(e) => setAvvisa(e.target.checked)}
              />
              🔔 Cliente da avvisare con il reminder, qualunque sia la durata
              {avvisa === undefined && cliente?.avvisaSempre && <span className="tenue">(impostato sul cliente)</span>}
            </label>
            <div className="riga">
              <button className="primario grande" disabled={!pronto} onClick={salva}>
                {(avvisi.length ? 'Salva comunque' : id ? 'Salva modifiche' : 'Conferma appuntamento') + (inviaConferma ? ' e invia' : '')}
              </button>
              {!pronto && (
                <span className="tenue">
                  {clientId == null ? 'Manca il cliente' : !bozza.length ? 'Manca il servizio' : "Manca l'orario"}
                </span>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
