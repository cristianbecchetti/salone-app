import { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db, useImpostazioni } from '../db';
import type { Rotta } from '../App';
import type { Appuntamento } from '../types';
import { daAssegnare, fasiDaAssegnare, fasceSalone, orarioEsteso, straordinarioDel } from '../lib/slots';
import { dataBreve, dataLunga, hm, lunedi, oggi, piuGiorni } from '../lib/tempo';
import { Modale, nomeCliente } from '../ui';
import { SceltaData } from '../scelte';
import GrigliaGiorno, { coloriClienti, fasceTesto, sigla } from '../GrigliaGiorno';

export default function Agenda(p: { giorno: string; setGiorno: (g: string) => void; vai: (r: Rotta) => void }) {
  const { giorno, setGiorno, vai } = p;
  const [vista, setVista] = useState<'giorno' | 'settimana'>('giorno');
  const imp = useImpostazioni();
  const operatori = useLiveQuery(() => db.operatori.toArray(), []) ?? [];
  const clienti = useLiveQuery(() => db.clienti.toArray(), []) ?? [];
  const eccezioni = useLiveQuery(() => db.eccezioni.toArray(), []) ?? [];
  const lun = lunedi(giorno);
  const settimana =
    useLiveQuery(() => db.appuntamenti.where('data').between(lun, piuGiorni(lun, 6), true, true).toArray(), [lun]) ?? [];

  const visibili = (g: string) =>
    settimana.filter((a) => a.data === g && a.stato !== 'annullato').sort((a, b) => a.inizio - b.inizio);
  const cliente = (a: Appuntamento) => nomeCliente(clienti.find((c) => c.id === a.clientId));
  const servizi = (a: Appuntamento) => [...new Set(a.fasi.map((f) => f.servizio))].join(', ');

  // appuntamenti da oggi in poi con fasi di lavoro senza operatore
  const [elencoAssegnare, setElencoAssegnare] = useState(false);
  const futuri = useLiveQuery(() => db.appuntamenti.where('data').aboveOrEqual(oggi()).toArray(), []) ?? [];
  const nonAssegnati = futuri.filter((a) => daAssegnare(a, operatori)).sort((x, y) => x.data.localeCompare(y.data) || x.inizio - y.inizio);
  const avvisoAssegnare = nonAssegnati.length > 0 && (
    <div className="avviso riga a-capo da-assegnare-avviso">
      <span className="cresce">
        ⚠ <b>{nonAssegnati.length}</b> {nonAssegnati.length === 1 ? 'appuntamento da assegnare' : 'appuntamenti da assegnare'} (da oggi in poi): manca
        l'operatore di almeno una fase.
      </span>
      <button className="piccolo" onClick={() => setElencoAssegnare(true)}>
        Mostra elenco
      </button>
    </div>
  );
  const finestraAssegnare = elencoAssegnare && (
    <Modale titolo="Appuntamenti da assegnare" onChiudi={() => setElencoAssegnare(false)}>
      {!nonAssegnati.length && <p className="tenue">Tutti gli appuntamenti hanno un operatore.</p>}
      {nonAssegnati.map((a) => (
        <button key={a.id} className="voce da-assegnare-voce" onClick={() => vai({ p: 'prenota', id: a.id })}>
          <span>
            <b className="capitalizza">{dataBreve(a.data)}</b> {hm(a.inizio)} · {cliente(a)}
            <span className="tenue">
              {' '}
              · senza operatore:{' '}
              {fasiDaAssegnare(a.fasi, operatori)
                .map((f) => `${f.nome} ${hm(f.inizio)}`)
                .join(', ')}
            </span>
          </span>
        </button>
      ))}
      <p className="tenue">Tocca un appuntamento per aprirlo e scegliere l'operatore, oppure trascina il blocco dalla colonna «Da assegnare» nell'agenda del giorno.</p>
    </Modale>
  );
  const passoGiorni = vista === 'giorno' ? 1 : 7;

  const testata = (
    <header className="testata">
      <button onClick={() => setGiorno(piuGiorni(giorno, -passoGiorni))} aria-label="Indietro">
        ‹
      </button>
      <button onClick={() => setGiorno(oggi())}>Oggi</button>
      <button onClick={() => setGiorno(piuGiorni(giorno, passoGiorni))} aria-label="Avanti">
        ›
      </button>
      <SceltaData valore={giorno} onChange={setGiorno} label="Vai alla data" chiuso={(d) => !orarioEsteso(d, fasceSalone(d, imp.settimana, eccezioni), operatori).length} />
      <h1 className="capitalizza">
        {vista === 'giorno' ? dataLunga(giorno) : `${dataBreve(lun)} – ${dataBreve(piuGiorni(lun, 6))}`}
      </h1>
      <span className="spazio" />
      <div className="segmenti">
        <button className={vista === 'giorno' ? 'attivo' : ''} onClick={() => setVista('giorno')}>
          Giorno
        </button>
        <button className={vista === 'settimana' ? 'attivo' : ''} onClick={() => setVista('settimana')}>
          Settimana
        </button>
      </div>
      <button className="primario" onClick={() => vai({ p: 'prenota', pre: { data: giorno } })}>
        + Appuntamento
      </button>
    </header>
  );

  if (vista === 'settimana') {
    return (
      <div className="pagina">
        {testata}
        {avvisoAssegnare}
        {finestraAssegnare}
        <div className="settimana">
          {Array.from({ length: 7 }, (_, i) => piuGiorni(lun, i)).map((g) => {
            const aperto = fasceSalone(g, imp.settimana, eccezioni);
            const lista = visibili(g);
            return (
              <div key={g} className={`giorno-sett${g === oggi() ? ' oggi' : ''}`}>
                <button
                  className="intest"
                  onClick={() => {
                    setGiorno(g);
                    setVista('giorno');
                  }}
                >
                  <strong className="capitalizza">{dataBreve(g)}</strong>
                  <span className="tenue">{aperto.length ? fasceTesto(aperto) : 'Chiuso'}</span>
                  {operatori
                    .filter((o) => o.attivo && straordinarioDel(o, g))
                    .map((o) => (
                      <span key={o.id} className="straord">
                        ⏱ {o.nome} {fasceTesto(straordinarioDel(o, g)!.fasce) || 'riposo'}
                      </span>
                    ))}
                </button>
                {lista.map((a, _i, tutti) => (
                  <button key={a.id} className={`voce-sett ${a.stato}`} onClick={() => vai({ p: 'prenota', id: a.id })}>
                    <i className="sigla" style={{ background: coloriClienti(tutti).get(a.clientId) }} aria-hidden>
                      {sigla(clienti.find((c) => c.id === a.clientId))}
                    </i>
                    <b>{hm(a.inizio)}</b> {cliente(a)}
                    {a.note?.trim() && (
                      <i className="segno-note" aria-label="Appuntamento con note" title={a.note.trim()}>
                        !
                      </i>
                    )}
                    {daAssegnare(a, operatori) && <span className="etichetta gialla da-assegnare">⚠ da assegnare</span>}
                    <span className="tenue">{servizi(a)}</span>
                  </button>
                ))}
                {!lista.length && orarioEsteso(g, aperto, operatori).length > 0 && <span className="tenue vuoto">—</span>}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  // ---- vista giorno ----
  return (
    <div className="pagina agenda">
      {testata}
      {avvisoAssegnare}
      {finestraAssegnare}
      <GrigliaGiorno
        giorno={giorno}
        appuntamenti={settimana}
        onVuoto={(inizio, staffId) => vai({ p: 'prenota', pre: { data: giorno, inizio, staffId } })}
        onApri={(id) => vai({ p: 'prenota', id })}
      />
      <p className="tenue legenda">
        Tocca uno spazio vuoto per prenotare a quell'ora, un appuntamento per modificarlo. <b>Trascina un blocco</b> (sul tablet: tieni
        premuto un attimo, poi sposta) in su o in giù per cambiare orario, su un'altra colonna per cambiare operatore. La colonnina tratteggiata a destra è la posa: in quel tempo l'operatore è libero.
      </p>
    </div>
  );
}
