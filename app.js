import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY } from './config.js';
import { rendre } from './rendu.js';

const sb = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);

// Supabase exige une adresse : CIP@usherbrooke.ca sert seulement d'identifiant (aucun courriel n'est envoyé).
const DOMAINE = 'usherbrooke.ca';
const adresseDe = (cip) => `${cip}@${DOMAINE}`;
const cipDe = (adresse) => String(adresse ?? '').split('@')[0];

let MAX_VERSIONS = 3; // remplacé par parametres.max_versions au chargement
const STATUTS = {
  afaire: 'À faire',
  attente: 'En attente de correction',
  complete: 'Complète',
  redaction: 'Idée juste, rédaction à reprendre',
  erreur: 'Erreur de raisonnement',
  incomplete: 'Incomplète',
};
const ERREURS = {
  'CIP non inscrit': "Ce CIP n'est pas sur la liste des étudiants du cours. Vérifiez-le, ou écrivez à l'enseignant.",
  'utilisateur non inscrit': "Votre compte n'est pas associé à un étudiant du cours. Écrivez à l'enseignant.",
  'solution vide': 'La solution est vide.',
  'question introuvable': "Cette question n'est pas (encore) publiée.",
  'version en attente de correction': "Votre version précédente attend encore sa correction. L'échéance étant passée, elle ne peut plus être remplacée.",
  'question complète': 'Cette question est complète : il ne reste rien à remettre.',
  'nombre maximal de versions atteint': 'Vous avez déjà remis le nombre maximal de versions pour cette question.',
  'macros_check': 'Vos macros sont trop longues (10 000 caractères au plus).',
};

const app = document.getElementById('app');
const etat = {
  session: null,
  etudiant: null,   // { cip, nom, macros }
  devoirs: [],
  questions: [],
  remises: [],
  retros: new Map(),
  contenus: {},     // textes rédigés par l'enseignant, par clé (accueil…)
  courante: null,   // id de la question affichée
  macrosAppliquees: false,
  macrosErreur: null,
};

// ---------------------------------------------------------------------------
// Utilitaires
// ---------------------------------------------------------------------------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const fmtDate = (iso) => new Intl.DateTimeFormat('fr-CA', {
  timeZone: 'America/Toronto', weekday: 'short', day: 'numeric', month: 'long',
  hour: '2-digit', minute: '2-digit',
}).format(new Date(iso));

function messageErreur(err) {
  const m = String(err?.message ?? err ?? '');
  for (const [cle, texte] of Object.entries(ERREURS)) if (m.includes(cle)) return texte;
  if (/Database error saving new user/i.test(m)) return ERREURS['CIP non inscrit'];
  if (/already registered|already exists/i.test(m)) {
    return "Un compte existe déjà pour ce CIP. Connectez-vous. Si vous n'avez jamais créé ce compte, avisez l'enseignant.";
  }
  if (/Invalid login credentials/i.test(m)) return 'CIP ou mot de passe incorrect.';
  if (/Password should be|weak/i.test(m)) return 'Le mot de passe doit contenir au moins 8 caractères.';
  return `Erreur : ${m}`;
}

async function mathjax() {
  while (!window.MathJax?.startup?.promise) await new Promise((r) => setTimeout(r, 100));
  await window.MathJax.startup.promise;
  return window.MathJax;
}

async function typeset(el) {
  const mj = await mathjax();
  mj.typesetClear([el]);
  try { await mj.typesetPromise([el]); } catch (e) { console.warn(e); }
}

// Préambule de l'étudiant : on retire les commentaires et les \usepackage (MathJax ne les lit pas).
function nettoyerMacros(texte) {
  return String(texte ?? '')
    .replace(/(^|[^\\])%.*$/gm, '$1')
    .replace(/\\usepackage(\[[^\]]*\])?\{[^}]*\}/g, '')
    .trim();
}

// Définit les macros de l'étudiant dans MathJax. Les définitions faites avec \newcommand
// restent en vigueur pour toutes les formules suivantes de la page.
async function appliquerMacros() {
  if (etat.macrosAppliquees || !etat.etudiant) return;
  etat.macrosAppliquees = true;
  const texte = nettoyerMacros(etat.etudiant.macros);
  if (!texte) return;
  const mj = await mathjax();
  try {
    const noeud = await mj.tex2chtmlPromise(texte, { display: false });
    const err = noeud.querySelector('mjx-merror');
    etat.macrosErreur = err ? (err.getAttribute('data-mjx-error') || err.textContent) : null;
  } catch (e) {
    etat.macrosErreur = String(e?.message ?? e);
  }
}

const cleVus = () => `mat847-vus-${etat.etudiant?.cip}`;
const vus = () => new Set(JSON.parse(localStorage.getItem(cleVus()) || '[]'));
function marquerVu(ids) {
  const s = vus();
  ids.forEach((id) => s.add(id));
  localStorage.setItem(cleVus(), JSON.stringify([...s]));
}
const cleBrouillon = (qid) => `mat847-brouillon-${etat.etudiant?.cip}-${qid}`;

const versionsDe = (qid) => etat.remises.filter((r) => r.question_id === qid).sort((a, b) => a.version - b.version);

// Les pastilles (index, légende, en-tête de la question) n'ont que quatre états ;
// le statut détaillé reste sur le badge de chaque rétroaction.
const PASTILLES = {
  afaire: 'À faire',
  attente: 'En attente de correction',
  retravailler: 'À retravailler',
  complete: 'Complète',
};
function pastilleDe(qid) {
  const e = etatDe(qid);
  return e === 'redaction' || e === 'erreur' || e === 'incomplete' ? 'retravailler' : e;
}

function etatDe(qid) {
  const v = versionsDe(qid);
  if (!v.length) return 'afaire';
  const r = etat.retros.get(v[v.length - 1].id);
  return r ? r.statut : 'attente';
}

function aNouveau(qid) {
  const s = vus();
  return versionsDe(qid).some((r) => etat.retros.has(r.id) && !s.has(r.id));
}

// La version 2 est demandée si la version 1 est corrigée, n'est pas complète, et si le
// devoir a une échéance de version 2 ; sans cette échéance, elle est facultative.
// Elle ne compte pour la note que si la version 1 était sérieuse et remise à temps.
function version2Demandee(q) {
  const v = versionsDe(q.id);
  const r = v.length === 1 ? etat.retros.get(v[0].id) : null;
  const d = devoirDe(q);
  return !!(r && r.statut !== 'complete' && r.effort && d.echeance_v2
    && new Date(v[0].remis_le) <= new Date(d.echeance));
}

const devoirDe = (q) => etat.devoirs.find((d) => d.id === q.devoir_id);
const passee = (iso) => iso && new Date(iso) < new Date();
const plage = (qs) => {
  const n = qs.map((q) => q.numero).sort((a, b) => a - b);
  if (!n.length) return '';
  return n.length === 1 ? `Question ${n[0]}` : `Questions ${n[0]} à ${n[n.length - 1]}`;
};

// ---------------------------------------------------------------------------
// En-tête et navigation
// ---------------------------------------------------------------------------

function vueCourante() {
  const h = location.hash;
  if (h.startsWith('#q-') || h === '#questions') return 'questions';
  if (h === '#macros') return 'macros';
  if (h === '#connexion') return 'connexion';
  return 'accueil';
}

function majEntete() {
  const vue = vueCourante();
  document.querySelectorAll('#menu a').forEach((a) => {
    if (a.dataset.vue === vue) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  const connecte = Boolean(etat.session);
  document.getElementById('usager-nom').textContent = connecte
    ? (etat.etudiant?.nom ?? cipDe(etat.session.user.email)) : '';
  document.getElementById('menu').hidden = !connecte;
  document.getElementById('deconnexion').hidden = !connecte;
  document.getElementById('wrapper').classList.toggle('large', vue === 'questions');
}

// ---------------------------------------------------------------------------
// Connexion
// ---------------------------------------------------------------------------

function afficherConnexion(mode = 'connexion', message = null) {
  const creer = mode === 'creer';
  app.innerHTML = `
    <div class="carte connexion">
      <h2>${creer ? 'Créer mon compte' : 'Connexion'}</h2>
      ${message?.type === 'info' ? `<div class="message info">${esc(message.texte)}</div>` : ''}
      <form id="form-connexion">
        <label for="cip">CIP</label>
        <input type="text" id="cip" autocomplete="username" autocapitalize="none" spellcheck="false"
               placeholder="abcd1234" pattern="[A-Za-z]{4}[0-9]{4}" title="Quatre lettres suivies de quatre chiffres" required>
        <label for="mdp">Mot de passe${creer ? ' (au moins 8 caractères)' : ''}</label>
        <input type="password" id="mdp" autocomplete="${creer ? 'new-password' : 'current-password'}" minlength="8" required>
        ${creer ? `<p class="aide">Choisissez un mot de passe propre à cette page, différent de celui de votre CIP à l'Université.</p>` : ''}
        <div class="actions">
          <button class="bouton" type="submit">${creer ? 'Créer mon compte' : 'Se connecter'}</button>
        </div>
      </form>
      <p class="aide">
        ${creer
          ? 'Déjà un compte ? <button type="button" class="lien" id="bascule">Se connecter</button>'
          : 'Première visite ? <button type="button" class="lien" id="bascule">Créer mon compte</button>'}
      </p>
      <p class="aide">Mot de passe oublié ? Écrivez à l'enseignant.</p>
      ${message && message.type !== 'info' ? `<div class="message ${message.type}">${esc(message.texte)}</div>` : ''}
    </div>`;
  document.getElementById('bascule').onclick = () => afficherConnexion(creer ? 'connexion' : 'creer');
  document.getElementById('form-connexion').onsubmit = async (ev) => {
    ev.preventDefault();
    const courriel = adresseDe(document.getElementById('cip').value.trim().toLowerCase());
    const mdp = document.getElementById('mdp').value;
    const bouton = ev.target.querySelector('button[type=submit]');
    bouton.disabled = true;
    const { error } = creer
      ? await sb.auth.signUp({ email: courriel, password: mdp })
      : await sb.auth.signInWithPassword({ email: courriel, password: mdp });
    bouton.disabled = false;
    if (error) afficherConnexion(mode, { type: 'erreur', texte: messageErreur(error) });
    // En cas de succès, onAuthStateChange recharge la page.
  };
}

// ---------------------------------------------------------------------------
// Données
// ---------------------------------------------------------------------------

async function charger() {
  const [et, dv, qs, rm, rt, pm, ct] = await Promise.all([
    sb.from('etudiants').select('cip, nom, macros').maybeSingle(),
    sb.from('devoirs').select('*').order('echeance'),
    sb.from('questions').select('id, devoir_id, numero, reference, titre, enonce').order('numero'),
    sb.from('remises').select('*'),
    sb.from('retroactions').select('*'),
    sb.from('parametres').select('max_versions').maybeSingle(),
    sb.from('contenus').select('cle, contenu'),
  ]);
  const erreur = [et, dv, qs, rm, rt, pm, ct].find((r) => r.error);
  if (erreur) throw erreur.error;
  etat.etudiant = et.data;
  etat.devoirs = dv.data;
  etat.questions = qs.data;
  etat.remises = rm.data;
  etat.retros = new Map(rt.data.map((r) => [r.remise_id, r]));
  if (pm.data) MAX_VERSIONS = pm.data.max_versions;
  etat.contenus = Object.fromEntries(ct.data.map((c) => [c.cle, c.contenu]));
}

// ---------------------------------------------------------------------------
// Accueil
// ---------------------------------------------------------------------------

function afficherAccueil() {
  const devoirs = etat.devoirs.map((d) => ({ ...d, questions: etat.questions.filter((q) => q.devoir_id === d.id) }));
  const lignesDevoirs = devoirs.length
    ? devoirs.map((d) => `
        <li><span class="term">${esc(d.titre)}</span>
          <span><a href="#q-${d.questions[0]?.numero ?? ''}">${plage(d.questions)}</a>
            <span class="meta-ligne">Version 1 : ${fmtDate(d.echeance)}${d.echeance_v2 ? ` · version 2 : ${fmtDate(d.echeance_v2)}` : ' · version 2 facultative'}</span></span></li>`).join('')
    : `<li><span class="term">—</span><span class="discret">Les dates des devoirs seront annoncées ici.</span></li>`;
  // Le texte de l'accueil est dans la base (table contenus), réservé aux étudiants connectés.
  const gabarit = etat.contenus?.accueil;
  app.innerHTML = gabarit
    ? gabarit.replace('{{devoirs}}', lignesDevoirs)
    : `<div class="carte"><p>La page d'accueil n'est pas encore rédigée.</p></div>`;
  typeset(app);
}

// ---------------------------------------------------------------------------
// Questions : une seule page, toutes les questions publiées
// ---------------------------------------------------------------------------

const LEGENDE = [
  ['afaire', 'var(--s-afaire)', 'transparent'],
  ['attente', 'var(--s-attente)', '#fdf3e1'],
  ['retravailler', 'var(--s-retravailler)', '#e3eefa'],
  ['complete', 'var(--s-complete)', 'var(--s-complete)'],
];

// Question choisie : celle de l'adresse (#q-N), sinon la première qui n'est pas complète.
function questionChoisie() {
  const n = Number((location.hash.match(/^#q-(\d+)$/) || [])[1]);
  return etat.questions.find((q) => q.numero === n)
    || etat.questions.find((q) => q.id === etat.courante)
    || etat.questions.find((q) => etatDe(q.id) !== 'complete')
    || etat.questions[0];
}

function afficherQuestions() {
  if (!etat.questions.length) {
    app.innerHTML = `<div class="carte"><p>Aucune question n'est encore publiée.</p></div>`;
    return;
  }
  app.innerHTML = `
    <div class="tableau">
      <aside class="carte liste" id="liste"></aside>
      <article class="carte question" id="question"></article>
    </div>`;
  const q = questionChoisie();
  etat.courante = q.id;
  afficherListe();
  afficherQuestion(q);
}

function afficherListe() {
  const total = etat.questions.length;
  const faites = etat.questions.filter((q) => etatDe(q.id) !== 'afaire').length;
  const completes = etat.questions.filter((q) => etatDe(q.id) === 'complete').length;
  const liste = document.getElementById('liste');
  if (!liste) return;
  liste.innerHTML = `
    <h2>Mes questions</h2>
    <p class="progression">${faites} remise${faites > 1 ? 's' : ''} sur ${total} · ${completes} complète${completes > 1 ? 's' : ''}</p>
    ${etat.devoirs.map((d) => {
      const qs = etat.questions.filter((q) => q.devoir_id === d.id);
      if (!qs.length) return '';
      return `
        <div class="devoir">
          <div class="devoir-echeance ${passee(d.echeance) ? 'passee' : ''}">avant le ${fmtDate(d.echeance)}</div>
          ${qs.some(version2Demandee) ? `<div class="devoir-echeance ${passee(d.echeance_v2) ? 'passee' : ''}">version 2 avant le ${fmtDate(d.echeance_v2)}</div>` : ''}
          <div class="pastilles">
            ${qs.map((q) => {
              const e = pastilleDe(q.id);
              return `<a class="pastille ${e} ${q.id === etat.courante ? 'choisie' : ''}" href="#q-${q.numero}"
                        title="Question ${q.numero} : ${PASTILLES[e]}" aria-label="Question ${q.numero} : ${PASTILLES[e]}">
                        ${q.numero}${aNouveau(q.id) ? '<span class="nouveau" title="Nouvelle rétroaction"></span>' : ''}
                      </a>`;
            }).join('')}
          </div>
        </div>`;
    }).join('')}
    <div class="legende">
      ${LEGENDE.map(([k, c, b]) => `<span style="--c:${c};--b:${b}">${PASTILLES[k]}</span>`).join('')}
    </div>`;
}

// La question choisie : énoncé, remises, rétroactions et éditeur.
function afficherQuestion(q) {
  const carte = document.getElementById('question');
  if (!carte) return;
  const d = devoirDe(q);
  const e = pastilleDe(q.id);
  const i = etat.questions.indexOf(q);
  const prec = etat.questions[i - 1];
  const suiv = etat.questions[i + 1];

  carte.innerHTML = `
    <div class="question-entete">
      <h3><span class="numero">${q.numero}.</span> ${q.titre ? esc(q.titre) : ''}</h3>
      <span class="badge ${e}">${PASTILLES[e]}</span>
    </div>
    <div class="meta-ligne">${q.reference ? `Exercice ${esc(q.reference)} des notes · ` : ''}version 1 avant le ${fmtDate(d.echeance)}${d.echeance_v2 ? ` · version 2, si la première n'est pas complète, avant le ${fmtDate(d.echeance_v2)}` : ' · version 2 facultative'}</div>
    <div class="enonce rendu">${rendre(q.enonce)}</div>
    <div class="travail" id="travail-${q.id}"></div>
    <div class="navigation">
      ${prec ? `<a href="#q-${prec.numero}">← Question ${prec.numero}</a>` : '<span></span>'}
      ${suiv ? `<a href="#q-${suiv.numero}">Question ${suiv.numero} →</a>` : '<span></span>'}
    </div>`;

  afficherTravail(q);
  typeset(carte);
}

function afficherTravail(q) {
  const d = devoirDe(q);
  const versions = versionsDe(q.id);
  const derniere = versions[versions.length - 1];
  const retroDerniere = derniere ? etat.retros.get(derniere.id) : null;
  // Échéance de la dernière version remise (de la première, s'il n'y en a pas encore).
  const echeance = !derniere || derniere.version === 1 ? d.echeance : derniere.version === 2 ? d.echeance_v2 : null;
  const echue = !echeance || passee(echeance);

  // Ce que l'étudiant peut faire maintenant.
  let mode;          // 'nouvelle', 'remplacer' ou null
  let explication = '';
  if (!derniere) {
    mode = 'nouvelle';
    if (echue) explication = "L'échéance est passée : cette remise ne compte plus pour la note, mais vous recevrez quand même une rétroaction.";
  } else if (!retroDerniere) {
    if (echue) {
      mode = null;
      explication = 'Votre solution est en attente de correction.';
    } else {
      mode = 'remplacer';
      explication = "Votre solution est en attente de correction. D'ici l'échéance, vous pouvez encore la remplacer (pour corriger une coquille, par exemple).";
    }
  } else if (derniere.version >= MAX_VERSIONS) {
    mode = null;
    explication = MAX_VERSIONS === 1
      ? 'Une seule version est permise par question.'
      : `Vous avez remis les ${MAX_VERSIONS} versions permises pour cette question.`;
  } else if (retroDerniere.statut === 'complete') {
    mode = null;
    explication = 'Cette question est complète : il ne reste rien à remettre.';
  } else if (version2Demandee(q)) {
    mode = 'nouvelle';
    explication = passee(d.echeance_v2)
      ? "L'échéance de la version 2 est passée : elle ne compte plus pour la note, mais vous recevrez quand même une rétroaction."
      : `Une version 2 est demandée, avant le ${fmtDate(d.echeance_v2)}. Tenez compte de la rétroaction. Comme pour la version 1, c'est l'effort qui compte pour la note, pas l'exactitude.`;
  } else {
    mode = 'nouvelle';
    explication = `Vous pouvez remettre une version ${derniere.version + 1}. Elle est facultative et ne compte pas pour la note${derniere.version + 1 === MAX_VERSIONS ? " ; c'est la dernière version permise" : ''}.`;
  }

  const travail = document.getElementById(`travail-${q.id}`);
  travail.innerHTML = `
    ${versions.map((r) => {
      const rt = etat.retros.get(r.id);
      return `
        <div class="version">
          <div class="version-entete">
            <span>Version ${r.version}</span>
            <span>remise le ${fmtDate(r.remis_le)}${r.modifie_le ? ` · modifiée le ${fmtDate(r.modifie_le)}` : ''}</span>
          </div>
          <div class="version-corps rendu">${rendre(r.contenu)}</div>
          ${rt ? `
            <div class="retro">
              <div class="retro-titre">Rétroaction <span class="badge ${rt.statut}">${STATUTS[rt.statut]}</span></div>
              <div class="rendu">${rendre(rt.contenu)}</div>
              ${rt.effort || r.version > 2 ? '' : `<p class="avertissement">Cette version ne satisfait pas le critère d'effort : elle ne compte pas pour la note des devoirs.</p>`}
            </div>` : `
            <div class="retro"><span class="badge attente">En attente de correction</span></div>`}
        </div>`;
    }).join('')}

    ${explication ? `<div class="message info">${esc(explication)}</div>` : ''}
    ${mode ? `
      <div class="editeur">
        <h4>${mode === 'remplacer' ? 'Remplacer ma solution en attente' : derniere ? `Version ${derniere.version + 1}` : 'Ma solution'}</h4>
        <textarea id="texte" spellcheck="false" placeholder="Écrivez votre solution en LaTeX. Exemple : Soit $p \\in M$. Par la Proposition 2.3, …"></textarea>
        <details class="guide">
          <summary>Aide-mémoire LaTeX</summary>
          <p>Formules dans le texte : <code>$f \\circ \\varphi^{-1}$</code>. Formules centrées : <code>\\[ ... \\]</code>.
          Ligne vide : nouveau paragraphe. Mise en forme : <code>\\emph{...}</code>, <code>\\textbf{...}</code>.
          Listes : <code>\\begin{enumerate} \\item ... \\end{enumerate}</code>. Démonstration : <code>\\begin{proof} ... \\end{proof}</code>.</p>
          <p>Les packages <code>amsmath</code>, <code>amssymb</code> et <code>mathtools</code> sont chargés.
          La page <a href="#macros">Mes macros</a> donne la liste complète, et permet de définir vos propres commandes.</p>
          <p>Votre texte est enregistré automatiquement dans ce navigateur pendant que vous écrivez : vous pouvez revenir le compléter plus tard avant de le soumettre.</p>
        </details>
        <p class="aide">N'écrivez pas votre nom dans votre solution : elle est transmise à Claude sans votre identité.</p>
        <div class="apercu-titre">Aperçu</div>
        <div class="apercu rendu" id="apercu"><span class="vide">L'aperçu apparaît ici.</span></div>
        <div class="actions">
          <button class="bouton" id="soumettre" type="button">${mode === 'remplacer' ? 'Remplacer ma solution' : 'Soumettre'}</button>
          <span class="aide" id="etat-brouillon"></span>
        </div>
        <div id="message-remise"></div>
      </div>` : ''}`;

  // Rétroactions maintenant vues.
  const nouvelles = versions.filter((r) => etat.retros.has(r.id)).map((r) => r.id);
  if (nouvelles.length && aNouveau(q.id)) {
    marquerVu(nouvelles);
    setTimeout(afficherListe, 0);
  }

  if (!mode) return;

  const texte = document.getElementById('texte');
  const apercu = document.getElementById('apercu');
  const etatBrouillon = document.getElementById('etat-brouillon');
  const brouillon = localStorage.getItem(cleBrouillon(q.id));
  texte.value = brouillon ?? (derniere ? derniere.contenu : '');
  if (brouillon) etatBrouillon.textContent = 'Brouillon restauré.';

  let minuterie;
  const majApercu = () => {
    apercu.innerHTML = texte.value.trim() ? rendre(texte.value) : '<span class="vide">L\'aperçu apparaît ici.</span>';
    typeset(apercu);
  };
  majApercu();
  texte.addEventListener('input', () => {
    localStorage.setItem(cleBrouillon(q.id), texte.value);
    etatBrouillon.textContent = 'Brouillon enregistré dans ce navigateur.';
    clearTimeout(minuterie);
    minuterie = setTimeout(majApercu, 400);
  });

  document.getElementById('soumettre').onclick = async () => {
    const contenu = texte.value;
    const msg = document.getElementById('message-remise');
    if (!contenu.trim()) {
      msg.innerHTML = `<div class="message erreur">${esc(ERREURS['solution vide'])}</div>`;
      return;
    }
    const question = mode === 'remplacer'
      ? 'Remplacer votre solution en attente par ce texte ?'
      : 'Soumettre cette solution ? Elle sera lue par l\'enseignant.';
    if (!confirm(question)) return;
    const bouton = document.getElementById('soumettre');
    bouton.disabled = true;
    const { error } = await sb.rpc('soumettre', { p_question_id: q.id, p_contenu: contenu });
    if (error) {
      bouton.disabled = false;
      msg.innerHTML = `<div class="message erreur">${esc(messageErreur(error))}</div>`;
      return;
    }
    localStorage.removeItem(cleBrouillon(q.id));
    await charger();
    afficherListe();
    afficherQuestion(q);
    document.getElementById(`travail-${q.id}`)?.insertAdjacentHTML('afterbegin',
      `<div class="message succes">Solution reçue. Vous verrez la rétroaction ici après la prochaine correction.</div>`);
  };
}

// ---------------------------------------------------------------------------
// Mes macros
// ---------------------------------------------------------------------------

const EXEMPLE_TEST = 'Soit $M$ une variété et $p \\in M$. Alors, $T_pM \\cong \\mathbb{R}^m$.';

function afficherMacros() {
  const macros = etat.etudiant.macros ?? '';
  app.innerHTML = `
    <div class="carte page-macros">
      <h2>Mes macros</h2>
      <p>Une macro est un raccourci pour une commande LaTeX que vous utilisez souvent.
      Par exemple, l'ensemble des nombres réels s'écrit <code>\\mathbb{R}</code>, ce qui est long à taper.
      Avec la définition suivante, il suffit d'écrire <code>\\R</code> :</p>
      <p><code>\\newcommand{\\R}{\\mathbb{R}}</code></p>
      <p>Vous pouvez définir vos propres macros ci-dessous. C'est facultatif, et aucune n'est définie au départ.
      Elles s'appliquent à toutes vos solutions, et l'enseignant les reçoit avec celles-ci.</p>
      <h3>Packages</h3>
      <p>Les formules sont affichées par MathJax, qui reconnaît une partie de LaTeX seulement.</p>
      <ul>
        <li><strong>Chargés :</strong> <code>amsmath</code>, <code>amssymb</code> et <code>mathtools</code>.</li>
        <li><strong>Chargés automatiquement</strong> dès qu'une de leurs commandes est utilisée : <code>amscd</code> (diagrammes commutatifs, avec l'environnement <code>CD</code>),
        <code>braket</code>, <code>bussproofs</code>, <code>cancel</code>, <code>color</code>, <code>extpfeil</code> et <code>mhchem</code>.</li>
        <li><strong>Non disponibles :</strong> tous les autres, dont <code>tikz</code> et <code>tikz-cd</code>. Les lignes <code>\\usepackage</code> sont ignorées.</li>
      </ul>
      <label for="macros">Mes définitions</label>
      <textarea id="macros" spellcheck="false">${esc(macros)}</textarea>
      <p class="aide">Commandes reconnues : <code>\\newcommand</code>, <code>\\renewcommand</code>, <code>\\DeclareMathOperator</code>, <code>\\DeclarePairedDelimiter</code>, <code>\\def</code>.</p>
      ${etat.macrosErreur ? `<div class="message erreur">Vos macros enregistrées contiennent une erreur : ${esc(etat.macrosErreur)}</div>` : ''}
      <label for="essai">Essai</label>
      <textarea id="essai" class="court" spellcheck="false">${esc(EXEMPLE_TEST)}</textarea>
      <div class="apercu rendu" id="apercu-macros"></div>
      <div class="actions">
        <button class="bouton" id="enregistrer" type="button">Enregistrer</button>
        <span class="aide">L'essai utilise vos macros enregistrées ; après l'enregistrement, la page se recharge.</span>
      </div>
      <div id="message-macros"></div>
    </div>`;
  const essai = document.getElementById('essai');
  const apercu = document.getElementById('apercu-macros');
  const majEssai = () => { apercu.innerHTML = rendre(essai.value); typeset(apercu); };
  majEssai();
  let minuterie;
  essai.addEventListener('input', () => { clearTimeout(minuterie); minuterie = setTimeout(majEssai, 300); });

  document.getElementById('enregistrer').onclick = async () => {
    const valeur = document.getElementById('macros').value;
    const msg = document.getElementById('message-macros');
    // Vérifier la syntaxe avant d'enregistrer.
    const mj = await mathjax();
    try {
      const noeud = await mj.tex2chtmlPromise(nettoyerMacros(valeur) || '{}', { display: false });
      const err = noeud.querySelector('mjx-merror');
      if (err) {
        msg.innerHTML = `<div class="message erreur">Erreur dans vos macros : ${esc(err.getAttribute('data-mjx-error') || err.textContent)}</div>`;
        return;
      }
    } catch (e) {
      msg.innerHTML = `<div class="message erreur">Erreur dans vos macros : ${esc(e?.message ?? e)}</div>`;
      return;
    }
    const { error } = await sb.rpc('enregistrer_macros', { p_macros: valeur });
    if (error) {
      msg.innerHTML = `<div class="message erreur">${esc(messageErreur(error))}</div>`;
      return;
    }
    location.reload();
  };
}

// ---------------------------------------------------------------------------
// Aiguillage
// ---------------------------------------------------------------------------

async function afficher() {
  majEntete();
  const vue = vueCourante();
  // Toute la page demande une connexion, l'accueil compris.
  if (!etat.session) return afficherConnexion();
  if (vue === 'connexion') { location.hash = '#accueil'; return; }
  if (!etat.etudiant) {
    app.innerHTML = `<div class="carte"><div class="message erreur">${esc(ERREURS['utilisateur non inscrit'])}</div></div>`;
    return;
  }
  if (vue === 'accueil') return afficherAccueil();
  if (vue === 'macros') return afficherMacros();
  return afficherQuestions();
}

async function demarrer(session) {
  etat.session = session;
  etat.etudiant = null;
  if (session) {
    try {
      await charger();
      await appliquerMacros();
    } catch (e) {
      majEntete();
      app.innerHTML = `<div class="carte"><div class="message erreur">${esc(messageErreur(e))}</div></div>`;
      return;
    }
    if (location.hash === '#connexion') { location.hash = '#accueil'; return; }
  }
  afficher();
}

window.addEventListener('hashchange', () => {
  // Passage d'une question à une autre : on ne redessine que la question et l'index.
  const n = Number((location.hash.match(/^#q-(\d+)$/) || [])[1]);
  const q = n && etat.questions.find((x) => x.numero === n);
  if (q && document.getElementById('question')) {
    etat.courante = q.id;
    afficherListe();
    afficherQuestion(q);
    if (document.getElementById('question').getBoundingClientRect().top < 0) {
      document.getElementById('question').scrollIntoView({ behavior: 'smooth' });
    }
    return;
  }
  afficher();
});

document.getElementById('deconnexion').onclick = async () => {
  await sb.auth.signOut();
  location.hash = '#accueil';
  location.reload(); // efface les macros personnelles de MathJax
};

let derniereSession;
sb.auth.onAuthStateChange((evenement, session) => {
  // Éviter de tout recharger quand le jeton est simplement renouvelé.
  if (evenement === 'TOKEN_REFRESHED') return;
  const id = session?.user?.id ?? null;
  if (evenement !== 'INITIAL_SESSION' && id === derniereSession) return;
  derniereSession = id;
  setTimeout(() => demarrer(session), 0);
});
