import type { Appuntamento, Eccezione, Fascia, Operatore, TipoFase } from '../types';
import { giornoSettimana, hm, piuGiorni } from './tempo';

/** Ordina le fasce e scarta quelle vuote o invertite. */
export function normalizza(fasce: Fascia[]): Fascia[] {
  return fasce.filter((f) => f.a > f.da).sort((x, y) => x.da - y.da);
}

export function intersezione(a: Fascia[], b: Fascia[]): Fascia[] {
  const out: Fascia[] = [];
  for (const x of a)
    for (const y of b) {
      const da = Math.max(x.da, y.da);
      const fine = Math.min(x.a, y.a);
      if (fine > da) out.push({ da, a: fine });
    }
  return normalizza(out);
}

/** Orari di apertura del salone in una data: l'eccezione, se c'è, vince sulla settimana tipo. */
export function fasceSalone(data: string, settimana: Fascia[][], eccezioni: Eccezione[]): Fascia[] {
  const e = eccezioni.find((x) => x.data === data);
  return normalizza(e ? e.fasce : (settimana[giornoSettimana(data)] ?? []));
}

/** Primo giorno di apertura successivo a `dopo` (entro 60 giorni), altrimenti il giorno dopo. */
export function prossimaApertura(dopo: string, settimana: Fascia[][], eccezioni: Eccezione[]): string {
  for (let i = 1; i <= 60; i++) {
    const g = piuGiorni(dopo, i);
    if (fasceSalone(g, settimana, eccezioni).length) return g;
  }
  return piuGiorni(dopo, 1);
}

/** Toglie dalle fasce gli intervalli indicati (es. il turno meno un'assenza dalle 14 alle 16). */
export function sottrai(fasce: Fascia[], togli: Fascia[]): Fascia[] {
  let resto = normalizza(fasce);
  for (const t of normalizza(togli)) {
    resto = resto.flatMap((f) => {
      if (t.a <= f.da || t.da >= f.a) return [f];
      return [
        { da: f.da, a: Math.min(f.a, t.da) },
        { da: Math.max(f.da, t.a), a: f.a },
      ].filter((x) => x.a > x.da);
    });
  }
  return resto;
}

/** Assenze dell'operatore in una data: tutto il giorno, oppure solo alcune fasce orarie. */
export function assenzeDel(op: Operatore, data: string): { interaGiornata: boolean; fasce: Fascia[] } {
  const delGiorno = op.assenze.filter((a) => a.dal <= data && data <= a.al);
  const parziali = delGiorno.filter((a) => a.da != null && a.a != null && a.a > a.da);
  return {
    interaGiornata: delGiorno.some((a) => a.da == null || a.a == null || !(a.a > a.da)),
    fasce: normalizza(parziali.map((a) => ({ da: a.da!, a: a.a! }))),
  };
}

/** Assente per tutta la giornata. */
export const assente = (op: Operatore, data: string) => assenzeDel(op, data).interaGiornata;

/** Orario straordinario dell'operatore in una data, se c'è. */
export const straordinarioDel = (op: Operatore, data: string) => op.straordinari?.find((s) => s.data === data);

/** Unisce le fasce che si toccano o si sovrappongono (es. 9–13 e 12–15 → 9–15). */
export function unisci(fasce: Fascia[]): Fascia[] {
  const out: Fascia[] = [];
  for (const f of normalizza(fasce)) {
    const u = out[out.length - 1];
    if (u && f.da <= u.a) u.a = Math.max(u.a, f.a);
    else out.push({ ...f });
  }
  return out;
}

/** Orari in cui si lavora in una data: l'apertura del salone più gli straordinari degli operatori attivi. */
export function orarioEsteso(data: string, salone: Fascia[], operatori: Operatore[]): Fascia[] {
  return unisci([...salone, ...operatori.filter((o) => o.attivo).flatMap((o) => straordinarioDel(o, data)?.fasce ?? [])]);
}

/**
 * Fasce in cui l'operatore è al lavoro in una data (dentro gli orari del salone, tolte le assenze orarie).
 * Uno straordinario per quella data sostituisce il turno, anche fuori dall'apertura del salone.
 */
export function turnoOperatore(op: Operatore, data: string, salone: Fascia[]): Fascia[] {
  if (!op.attivo) return [];
  const { interaGiornata, fasce } = assenzeDel(op, data);
  if (interaGiornata) return [];
  const extra = straordinarioDel(op, data);
  if (extra) return sottrai(extra.fasce, fasce);
  const t = op.turni[giornoSettimana(data)];
  return sottrai(t == null ? salone : intersezione(t, salone), fasce);
}

export interface Impegno {
  staffId: number;
  da: number;
  a: number;
}

/** Intervalli in cui gli operatori sono occupati: solo le fasi di lavoro, la posa li libera. */
export function impegniDa(appuntamenti: Appuntamento[], escludiId?: number): Impegno[] {
  const out: Impegno[] = [];
  for (const a of appuntamenti) {
    if (a.id === escludiId || a.stato === 'annullato' || a.stato === 'assente') continue;
    for (const f of a.fasi)
      if (f.tipo === 'lavoro' && f.staffId != null && f.durata > 0)
        out.push({ staffId: f.staffId, da: f.inizio, a: f.inizio + f.durata });
  }
  return out;
}

const dentro = (fasce: Fascia[], da: number, a: number) => fasce.some((f) => f.da <= da && a <= f.a);
const libero = (impegni: Impegno[], staffId: number, da: number, a: number) =>
  !impegni.some((i) => i.staffId === staffId && i.da < a && da < i.a);

export interface FaseRichiesta {
  tipo: TipoFase;
  durata: number;
  /** skill richiesta per la fase; assente = chiunque */
  competenza?: string;
}
export interface OperatoreSlot {
  id: number;
  turno: Fascia[];
  competenze: string[];
}
export interface Slot {
  inizio: number;
  fine: number;
  /** operatore di ogni fase, nello stesso ordine di `fasi` (null per la posa) */
  staff: (number | null)[];
  haSkill: boolean;
}

/**
 * Slot liberi in un giorno. L'intero appuntamento deve stare in un'unica fascia di apertura;
 * ogni fase di lavoro deve cadere nel turno del suo operatore e non sovrapporsi ai suoi impegni.
 * Propone sia un solo operatore per tutte le fasi (con tutte le skill, o chiunque se
 * `ancheSenzaSkill`), sia squadre in cui ogni fase va a un operatore che ne ha la skill
 * (es. taglio a uno, piega a un altro).
 */
export function trovaSlot(p: {
  fasi: FaseRichiesta[];
  salone: Fascia[];
  operatori: OperatoreSlot[];
  impegni: Impegno[];
  passo: number;
  nonPrimaDi?: number;
  ancheSenzaSkill?: boolean;
}): Slot[] {
  const totale = p.fasi.reduce((s, f) => s + f.durata, 0);
  if (!totale) return [];
  const passo = Math.max(1, p.passo);
  const lavoro = p.fasi.map((f, i) => (f.tipo === 'lavoro' && f.durata > 0 ? i : -1)).filter((i) => i >= 0);
  const sa = (op: OperatoreSlot, i: number) => !p.fasi[i].competenza || op.competenze.includes(p.fasi[i].competenza!);
  const squadrePossibili = lavoro.length > 1 && Math.pow(p.operatori.length, lavoro.length) <= 5000;
  const out: Slot[] = [];
  for (const fascia of p.salone) {
    for (let t = fascia.da; t + totale <= fascia.a; t += passo) {
      if (t < (p.nonPrimaDi ?? 0)) continue;
      const inizi: number[] = [];
      let c = t;
      for (const f of p.fasi) {
        inizi.push(c);
        c += f.durata;
      }
      const puo = (op: OperatoreSlot, i: number) =>
        dentro(op.turno, inizi[i], inizi[i] + p.fasi[i].durata) &&
        libero(p.impegni, op.id, inizi[i], inizi[i] + p.fasi[i].durata);
      const slot = (scelti: number[], haSkill: boolean): Slot => ({
        inizio: t,
        fine: t + totale,
        staff: p.fasi.map((_, i) => scelti[lavoro.indexOf(i)] ?? null),
        haSkill,
      });

      // un solo operatore per tutto
      for (const op of p.operatori) {
        if (!lavoro.every((i) => puo(op, i))) continue;
        const haSkill = lavoro.every((i) => sa(op, i));
        if (haSkill || p.ancheSenzaSkill) out.push(slot(lavoro.map(() => op.id), haSkill));
      }
      // più operatori, ciascuno con la skill della propria fase
      if (squadrePossibili) {
        const candidati = lavoro.map((i) => p.operatori.filter((op) => sa(op, i) && puo(op, i)));
        const giro = (k: number, scelti: number[]) => {
          if (k === lavoro.length) {
            if (new Set(scelti).size > 1) out.push(slot(scelti, true));
            return;
          }
          for (const op of candidati[k]) giro(k + 1, [...scelti, op.id]);
        };
        if (candidati.every((x) => x.length)) giro(0, []);
      }
    }
  }
  return out.sort((x, y) => x.inizio - y.inizio);
}

/** Dopo un cambio di operatore: la posa segue l'operatore della fase di lavoro che la precede. */
export function allineaPose<T extends { tipo: TipoFase; staffId: number | null }>(fasi: T[]): T[] {
  return fasi.map((f, i) => {
    if (f.tipo !== 'posa') return f;
    const vicino = fasi.slice(0, i).reverse().find((x) => x.tipo === 'lavoro') ?? fasi.slice(i).find((x) => x.tipo === 'lavoro');
    return { ...f, staffId: vicino?.staffId ?? null };
  });
}

export interface FaseDaVerificare {
  nome: string;
  tipo: TipoFase;
  inizio: number;
  durata: number;
  staffId: number | null;
  competenza?: string;
}

/**
 * Avvisi (non bloccanti) per un appuntamento composto a mano:
 * fuori orario, operatore non assegnato / assente / fuori turno / occupato / senza skill.
 */
export function verifica(p: {
  data: string;
  fasi: FaseDaVerificare[];
  salone: Fascia[];
  operatori: Operatore[];
  impegni: Impegno[];
}): string[] {
  const avvisi = new Set<string>();
  if (!p.fasi.length) return [];
  const inizio = p.fasi[0].inizio;
  const ultima = p.fasi[p.fasi.length - 1];
  const fine = ultima.inizio + ultima.durata;
  // gli straordinari degli operatori allungano l'orario utile del giorno
  const ambito = orarioEsteso(p.data, p.salone, p.operatori);
  if (!ambito.length) avvisi.add('Il salone è chiuso in questa data.');
  else if (!dentro(ambito, inizio, fine))
    avvisi.add(`L'appuntamento (${hm(inizio)}–${hm(fine)}) esce dall'orario di apertura.`);

  for (const f of p.fasi) {
    if (f.tipo !== 'lavoro' || f.durata <= 0) continue;
    const quando = `${f.nome} (${hm(f.inizio)}–${hm(f.inizio + f.durata)})`;
    if (f.staffId == null) {
      avvisi.add(`Nessun operatore assegnato a ${quando}.`);
      continue;
    }
    const op = p.operatori.find((o) => o.id === f.staffId);
    if (!op) {
      avvisi.add(`L'operatore di ${quando} non esiste più.`);
      continue;
    }
    if (f.competenza && !op.competenze.includes(f.competenza)) avvisi.add(`${op.nome} non ha la skill "${f.competenza}".`);
    const assenze = assenzeDel(op, p.data);
    const sovrapposta = assenze.fasce.find((x) => x.da < f.inizio + f.durata && f.inizio < x.a);
    if (assenze.interaGiornata) avvisi.add(`${op.nome} è assente in questa data.`);
    else if (sovrapposta) avvisi.add(`${op.nome} è assente dalle ${hm(sovrapposta.da)} alle ${hm(sovrapposta.a)}.`);
    else if (ambito.length && !dentro(turnoOperatore(op, p.data, p.salone), f.inizio, f.inizio + f.durata))
      avvisi.add(`${op.nome} non è in turno durante ${quando}.`);
    if (!libero(p.impegni, op.id!, f.inizio, f.inizio + f.durata))
      avvisi.add(`${op.nome} è già occupato durante ${quando}.`);
  }
  return [...avvisi];
}

/** Fascia oraria con nome, usata in prenotazione per filtrare gli orari (es. "Mattina" 9–13). */
export interface FasciaNominata extends Fascia {
  nome: string;
}

/** L'orario di inizio cade in una delle fasce scelte? Nessuna fascia scelta = tutti gli orari. */
export const nelleFasce = (inizio: number, fasce: Fascia[]) => !fasce.length || fasce.some((f) => inizio >= f.da && inizio < f.a);

/**
 * Il primo appuntamento disponibile: l'orario più presto; a parità di orario
 * preferisce un solo operatore per tutte le fasi, poi chi ha la skill.
 */
export function primoSlot(slot: Slot[]): Slot | undefined {
  const unico = (s: Slot) => new Set(s.staff.filter((x) => x != null)).size <= 1;
  return [...slot].sort(
    (x, y) => x.inizio - y.inizio || Number(unico(y)) - Number(unico(x)) || Number(y.haSkill) - Number(x.haSkill),
  )[0];
}

/**
 * Fasi di lavoro senza operatore: non assegnate oppure assegnate a un operatore che non esiste più.
 * `operatori` vuoto = elenco non ancora caricato: conta solo le fasi senza operatore.
 */
export function fasiDaAssegnare<T extends { tipo: TipoFase; durata: number; staffId: number | null }>(fasi: T[], operatori: { id?: number }[]): T[] {
  const ids = new Set(operatori.map((o) => o.id));
  return fasi.filter((f) => f.tipo === 'lavoro' && f.durata > 0 && (f.staffId == null || (operatori.length > 0 && !ids.has(f.staffId))));
}

/** Appuntamento ancora da svolgere (prenotato) con almeno una fase di lavoro senza operatore. */
export const daAssegnare = (a: Appuntamento, operatori: { id?: number }[]) =>
  a.stato === 'prenotato' && fasiDaAssegnare(a.fasi, operatori).length > 0;

/** Massima riduzione complessiva delle fasi ottimizzabili per trovare posto (minuti). */
export const RIDUZIONE_MAX = 15;

export interface FaseRiducibile {
  durata: number;
  ottimizzabile?: boolean;
  /** durata minima ammessa (fasi a durata variabile) */
  min?: number;
}

/**
 * Tutti i modi di accorciare le fasi ottimizzabili a passi di 5 minuti, dal più piccolo al più grande,
 * senza superare `massimo` in tutto e senza scendere sotto il minimo della fase (o sotto 5 minuti).
 * Ogni elemento è il vettore delle durate (stesso ordine delle fasi).
 */
export function riduzioniPossibili(fasi: FaseRiducibile[], massimo = RIDUZIONE_MAX, passo = 5): number[][] {
  const idx = fasi.map((f, i) => (f.ottimizzabile ? i : -1)).filter((i) => i >= 0);
  const limite = idx.map((i) => Math.max(0, Math.floor((fasi[i].durata - Math.max(5, fasi[i].min ?? 5)) / passo)));
  const out: { durate: number[]; tot: number }[] = [];
  const giro = (k: number, tagli: number[], tot: number) => {
    if (k === idx.length) {
      if (tot > 0) {
        const durate = fasi.map((f) => f.durata);
        idx.forEach((i, j) => (durate[i] -= tagli[j] * passo));
        out.push({ durate, tot });
      }
      return;
    }
    for (let n = 0; n <= limite[k] && tot + n * passo <= massimo; n++) giro(k + 1, [...tagli, n], tot + n * passo);
  };
  giro(0, [], 0);
  return out.sort((a, b) => a.tot - b.tot).map((x) => x.durate);
}

export interface SlotRidotto extends Slot {
  /** durate accorciate di ogni fase, nello stesso ordine */
  durate: number[];
  /** minuti tolti in tutto */
  riduzione: number;
}

/**
 * Orari che si liberano solo accorciando le fasi ottimizzabili (al massimo `RIDUZIONE_MAX` minuti in tutto).
 * Per ogni orario e operatore tiene la riduzione più piccola; esclude quelli già disponibili senza riduzioni.
 */
export function trovaSlotRidotti(
  p: Omit<Parameters<typeof trovaSlot>[0], 'fasi'> & { fasi: (FaseRichiesta & FaseRiducibile)[] },
  normali: Slot[],
): SlotRidotto[] {
  const chiave = (s: Slot) => `${s.inizio}|${s.staff.join('-')}`;
  const visti = new Set(normali.map(chiave));
  const totale = p.fasi.reduce((t, f) => t + f.durata, 0);
  const out: SlotRidotto[] = [];
  for (const durate of riduzioniPossibili(p.fasi)) {
    const fasi = p.fasi.map((f, i) => ({ ...f, durata: durate[i] }));
    for (const s of trovaSlot({ ...p, fasi })) {
      const k = chiave(s);
      if (visti.has(k)) continue;
      visti.add(k);
      out.push({ ...s, durate, riduzione: totale - durate.reduce((t, d) => t + d, 0) });
    }
  }
  return out.sort((x, y) => x.inizio - y.inizio || x.riduzione - y.riduzione);
}

export interface FaseUnibile {
  nome: string;
  tipo: TipoFase;
  durata: number;
  serviceId: number;
  /** altri servizi scelti di cui questa fase fa le veci (es. la Piega in comune) */
  ancheDi?: number[];
}

const nomeFase = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Più servizi con una fase di lavoro dallo stesso nome (es. due "Piega"): ne resta una sola,
 * l'ultima (di solito la finitura), con la durata più lunga delle due. Le pose non si uniscono.
 * Restituisce anche i nomi delle fasi unite.
 */
export function unisciFasiUguali<T extends FaseUnibile>(fasi: T[], nonUnire: string[] = []): { fasi: T[]; unite: string[] } {
  const escluse = new Set(nonUnire.map(nomeFase));
  const out: (T | null)[] = fasi.map((f) => ({ ...f }));
  const tenuta = new Map<string, number>();
  const unite = new Set<string>();
  for (let i = out.length - 1; i >= 0; i--) {
    const f = out[i]!;
    if (f.tipo !== 'lavoro') continue;
    const k = nomeFase(f.nome);
    if (escluse.has(k)) continue;
    const j = tenuta.get(k);
    if (j == null || out[j]!.serviceId === f.serviceId) {
      if (j == null) tenuta.set(k, i);
      continue;
    }
    const t = out[j]!;
    t.durata = Math.max(t.durata, f.durata);
    t.ancheDi = [...new Set([...(t.ancheDi ?? []), f.serviceId, ...(f.ancheDi ?? [])])].filter((id) => id !== t.serviceId);
    unite.add(t.nome);
    out[i] = null;
  }
  return { fasi: out.filter((f): f is T => f !== null), unite: [...unite] };
}

/**
 * Toglie un servizio: spariscono le sue fasi, ma una fase in comune con un altro servizio ancora scelto
 * resta e passa a quel servizio.
 */
export function togliServizio<T extends FaseUnibile & { servizio: string }>(fasi: T[], serviceId: number, nomeDi: (id: number) => string): T[] {
  return fasi.flatMap((f) => {
    const altri = (f.ancheDi ?? []).filter((id) => id !== serviceId);
    if (f.serviceId !== serviceId) return [{ ...f, ancheDi: altri.length ? altri : undefined }];
    if (!altri.length) return [];
    const [nuovo, ...resto] = altri;
    return [{ ...f, serviceId: nuovo, servizio: nomeDi(nuovo), ancheDi: resto.length ? resto : undefined }];
  });
}
