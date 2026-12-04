export const MAINTAINER_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const WRITE_PERMISSIONS = new Set(['admin', 'maintain', 'write']);
const COMMANDS = ['recheck', 'review', 'triage', 'learn', 'draft-pr', 'fix-nits', 'help'];
const MAINTAINER_ONLY = new Set(['review', 'triage', 'learn', 'draft-pr', 'fix-nits']);

/** The command on the first line of a comment, `/centinela <name>`, or null. */
export function parseCommand(body = '') {
  const match = body
    .slice(0, 200)
    .trimStart()
    .match(/^\/centinela(?:[ \t]+([a-z][a-z-]*)(?:[ \t]+(?:--(?:again|full)|[0-9a-f]{40}))*)?[ \t]*(?:\r?\n|$)/i);
  if (!match) return null;
  return (match[1] ?? 'help').toLowerCase();
}

export const knownCommand = name => COMMANDS.includes(name);

export const isMaintainer = ({ login, association, config }) => {
  const lower = String(login ?? '').toLowerCase();
  return (
    MAINTAINER_ASSOCIATIONS.has(association) ||
    (config.maintainers ?? []).some(m => String(m).toLowerCase() === lower)
  );
};

/**
 * Verifies repository write+ maintainer status when the GitHub permission endpoint is available,
 * preventing read-only or triage outside collaborators from passing maintainer gates.
 */
export async function isVerifiedMaintainer({ client, login, association, config }) {
  const lower = String(login ?? '').toLowerCase();
  if (!lower) return false;
  if ((config.maintainers ?? []).some(m => String(m).toLowerCase() === lower)) return true;
  if (association === 'OWNER') return true;
  if (typeof client?.collaboratorPermission === 'function') {
    const permission = await client.collaboratorPermission(login).catch(() => null);
    return WRITE_PERMISSIONS.has(permission);
  }
  return MAINTAINER_ASSOCIATIONS.has(association);
}

/** The author and maintainers may run safe checks; AI, learning and execution commands stay maintainer-only. */
export function canRun({ name, login, association, itemAuthor, config }) {
  if (MAINTAINER_ONLY.has(name)) return isMaintainer({ login, association, config });
  return login === itemAuthor || isMaintainer({ login, association, config });
}

/** `--again` after the command name asks for a review the current commit already has. */
export const wantsAgain = (body = '') =>
  /^\s*\/centinela[ \t]+\S+(?:[ \t]+--\S+)*[ \t]+--again\b/i.test(body);

/** `--full` forces a full-PR review instead of an incremental blob-delta review. */
export const wantsFull = (body = '') =>
  /^\s*\/centinela[ \t]+\S+(?:[ \t]+--\S+)*[ \t]+--full\b/i.test(body);

const HELP = {
  en: [
    'Commands Centinela understands, from the author or a maintainer:',
    '',
    '- `/centinela recheck` runs the checks again.',
    '- `/centinela review` asks AI for a deep agentic review (maintainers only; pass `--full` or `--again`).',
    '- `/centinela triage` runs AI issue triage for duplicates, already-fixed checks and direction (maintainers only).',
    '- `/centinela learn` harvests recent maintainer reviews and updates learned rules (maintainers only).',
    '- `/centinela draft-pr` opens a Draft PR from an issue via Tier 2 execution (maintainers only).',
    '- `/centinela fix-nits <sha>` applies mechanical review fixes at the head commit you reviewed via Tier 2 (maintainers only).',
    '- `/centinela help` shows this list.',
  ],
  es: [
    'Comandos que Centinela entiende, del autor o de un mantenedor:',
    '',
    '- `/centinela recheck` ejecuta los chequeos de nuevo.',
    '- `/centinela review` pide una revisión agéntica profunda con IA (solo mantenedores; agregue `--full` o `--again`).',
    '- `/centinela triage` ejecuta triage con IA en el issue: duplicados, ya resuelto en main y guía (solo mantenedores).',
    '- `/centinela learn` cosecha revisiones recientes y propone actualizar los aprendizajes (solo mantenedores).',
    '- `/centinela draft-pr` abre un Draft PR desde un issue con Tier 2 (solo mantenedores).',
    '- `/centinela fix-nits <sha>` aplica correcciones mecánicas en el commit head que revisó con Tier 2 (solo mantenedores).',
    '- `/centinela help` muestra esta lista.',
  ],
};

const HELP_ES_TU = HELP.es.map(line =>
  line.replace('agregue `--full`', 'agrega `--full`').replace('que revisó con', 'que revisaste con')
);

export const helpText = (language, formality = 'usted') =>
  (language === 'es' && formality === 'tu' ? HELP_ES_TU : HELP[language]).join('\n');
