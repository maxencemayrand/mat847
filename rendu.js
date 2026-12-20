// Rendu « LaTeX léger » : convertit le texte d'une solution ou d'un énoncé en HTML.
// Les formules sont laissées telles quelles (protégées) et rendues ensuite par MathJax.
// Reconnu en mode texte : paragraphes (ligne vide), \emph, \textit, \textbf, \defn,
// listes (enumerate, itemize, \item), démonstrations (proof), ~, --, ---, \\.

const ESC = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Un argument entre accolades, avec au plus deux niveaux d'accolades imbriquées.
const ARG = '\\{((?:[^{}]|\\{(?:[^{}]|\\{[^{}]*\\})*\\})*)\\}';

const MATHS = new RegExp(
  [
    '\\$\\$[\\s\\S]+?\\$\\$',
    '\\\\\\[[\\s\\S]+?\\\\\\]',
    '\\\\\\([\\s\\S]+?\\\\\\)',
    '\\\\begin\\{(equation\\*?|align\\*?|gather\\*?|multline\\*?|alignat\\*?)\\}[\\s\\S]+?\\\\end\\{\\1\\}',
    '(?<!\\\\)\\$(?:\\\\.|[^$\\\\])+?\\$',
  ].join('|'),
  'g'
);

export function rendre(source) {
  if (!source) return '';

  // Commentaires : de % (non précédé de \) à la fin de la ligne.
  let s = source.replace(/(^|[^\\])%.*$/gm, '$1');

  // Protéger les formules.
  const maths = [];
  s = s.replace(MATHS, (m) => {
    maths.push(m);
    return `\u0000${maths.length - 1}\u0000`;
  });

  s = ESC(s);

  // Commandes sans effet à l'écran.
  s = s.replace(/\\(noindent|smallskip|medskip|bigskip|par|centering)\b\s*/g, '');

  // Caractères et tirets.
  s = s
    .replace(/\\%/g, '%')
    .replace(/\\&amp;/g, '&amp;')
    .replace(/\\_/g, '_')
    .replace(/\\#/g, '#')
    .replace(/~/g, '\u00a0')
    .replace(/---/g, '\u2014')
    .replace(/--/g, '\u2013')
    .replace(/\\\\(\[[^\]]*\])?/g, '<br>');

  // Mise en forme du texte (deux passes pour les imbrications).
  for (let i = 0; i < 2; i++) {
    s = s
      .replace(new RegExp('\\\\(?:emph|textit)' + ARG, 'g'), '<em>$1</em>')
      .replace(new RegExp('\\\\textbf' + ARG, 'g'), '<strong>$1</strong>')
      .replace(new RegExp('\\\\defn' + ARG, 'g'), '<strong><em>$1</em></strong>')
      .replace(new RegExp('\\\\underline' + ARG, 'g'), '<u>$1</u>')
      .replace(new RegExp('\\\\text(?:rm|normal)?' + ARG, 'g'), '$1');
  }

  // Démonstrations.
  s = s
    .replace(/\\begin\{proof\}(?:\[([^\]]*)\])?/g, (_, titre) =>
      `<div class="preuve"><em>${titre ? titre : 'Démonstration'}.</em> `)
    .replace(/\\end\{proof\}/g, ' <span class="qed">∎</span></div>');

  // Listes.
  s = s
    .replace(/\\begin\{enumerate\}(?:\[([^\]]*)\])?/g, (_, opt) => {
      if (opt && /alph/.test(opt)) return '<ol class="alpha">';
      if (opt && /roman/.test(opt)) return '<ol class="roman">';
      return '<ol>';
    })
    .replace(/\\end\{enumerate\}/g, '</ol>')
    .replace(/\\begin\{itemize\}(?:\[[^\]]*\])?/g, '<ul>')
    .replace(/\\end\{itemize\}/g, '</ul>')
    .replace(/\\item(?:\[([^\]]*)\])?\s*/g, (_, etiquette) =>
      etiquette ? `<li class="etiquette"><strong>${etiquette}</strong> ` : '<li>');

  // Paragraphes.
  s = s.trim().replace(/\n[ \t]*\n\s*/g, '<span class="par"></span>');

  // Rétablir les formules.
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => ESC(maths[Number(i)]));

  return s;
}
