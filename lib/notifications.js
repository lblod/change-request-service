import { v4 as uuidv4 } from 'uuid';
import { SERVICE_AGENT, EMAIL_BASE } from '../constants.js';
import { emailInsertQuery, personEmailQuery } from './queries.js';
import { rows } from './sparql-result.js';

/**
 * E-mail notifications: after the service stores a step, it writes the mails the configuration
 * lists for that step (config.notifications, see loadConfig) as nmo:Email records in the outbox
 * folder of the stack's mailbox. deliver-email-service sends what it finds there. The service
 * writes them through its scope, like everything else it writes: sparql-parser must grant the
 * scope nmo:Email in the mail graph (docs/authorization.md).
 *
 * A mail is never worth a failed request: every error is logged and swallowed, and a mail that
 * could not be written is lost. Nothing is sent unless the configuration lists mails and the
 * environment names a sender and the address of the frontend, and every address it names is one
 * address; a recipient without an address gets no mail.
 */

// One address, as the service writes it into nmo:emailTo: nothing that could add a second
// recipient or a header (deliver-email-service splits the value on commas), and no ":" (in
// "a@b.example:c@d.example" a mail server reads a group, and delivers to the second address).
const isAddress = (value) => typeof value === 'string' && value.length <= 254 && /^[^\s,;:<>"()[\]\\@]+@[^\s,;:<>"()[\]\\@]+$/.test(value);
// A sender: an address, or a name with the address between angle brackets.
const isSender = (value) => isAddress(value) || (/^[^<>\r\n]+ <[^<>]+>$/.test(value) && isAddress(value.slice(value.indexOf('<') + 1, -1)));
const isWebAddress = (value) => /^https?:\/\/[^\s/]+(\/\S*)?$/.test(value);

const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();
const cut = (text, limit) => {
  const characters = [...text];
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : text;
};
// The name of an organisation is what a user typed, and it may be long (a text attribute holds up
// to 10000 characters). In a mail it is one line of at most NAME_LIMIT characters, without the
// characters that hide or reorder text (control and format characters).
const NAME_LIMIT = 200;
const nameOf = (name) => cut(oneLine(String(name ?? '').replace(/\p{Cf}/gu, '').replace(/\p{Cc}/gu, ' ')), NAME_LIMIT);
// sparql-parser stores a literal of more than 4096 characters as a file and writes the IRI of
// that file in its place, which deliver-email-service would send as the mail. A subject and a
// text stay well under it, whatever the configuration and the name hold.
const SUBJECT_LIMIT = 250;
const TEXT_LIMIT = 3500;

/** Why the settings cannot be used, or null: an address that is not one address, a frontend that is not a web address. */
function invalidSetting(settings) {
  if (!isSender(settings.from)) return 'EMAIL_FROM must be an e-mail address, or a name with the address between < and >';
  for (const [name, value] of [['EMAIL_TO_ABB', settings.abb], ['EMAIL_TO_TECHNICAL', settings.technical], ['EMAIL_REDIRECT_TO', settings.redirect]]) {
    if (value && !isAddress(value)) return `${name} must be one e-mail address, without a name`;
  }
  for (const [name, value] of [['EMAIL_BASE_URL', settings.baseUrl], ['EMAIL_BASE_URL_ABB', settings.abbBaseUrl]]) {
    if (value && !isWebAddress(value)) return `${name} must be the address of the frontend, as in "https://lokaleverkenner.example"`;
  }
  return null;
}

/** Who took a step: the service itself, ABB, or the requester (anyone else). */
export function actorOf(step, config) {
  if (step.agent === SERVICE_AGENT) return 'service';
  return step.organisation === config.abbUri ? 'abb' : 'requester';
}

/**
 * The configured mails a stored step sets off for a request. What ABB changes itself does not go
 * through the validation flow: ABB is the requester and the validator, and nobody waits for the
 * other side. So a request ABB submitted sets off no mail to the requester or to ABB, whatever
 * happens to it (it waited for a review of its conflicts, or its apply failed and it was taken
 * up again); only the technical address hears of it, when its apply fails.
 */
export function mailsFor(config, { request, step }) {
  const by = actorOf(step, config);
  const requestedByAbb = request.actorUri === config.abbUri;
  return (config.notifications?.mails ?? []).filter(
    (mail) =>
      (!mail.step || mail.step === step.type) &&
      (!mail.status || mail.status === step.status) &&
      (!mail.by || mail.by === by) &&
      mail.kinds.includes(request.kind) &&
      (!requestedByAbb || mail.to === 'technical'),
  );
}

/** Fills the {{placeholders}} of a subject or a text. */
export function render(template, values) {
  return template.replace(/\{\{\s*([a-z]+)\s*\}\}/g, (_match, name) => values[name] ?? '');
}

/**
 * settings: { from, abb, technical, redirect, baseUrl, abbBaseUrl, graph, folder } from the
 * environment (constants.js). Returns { enabled, reason, notify }: reason says why nothing is
 * sent (nothing configured, or a setting that cannot be used), for the start-up log;
 * notify({ request, step }) writes the mails and never throws.
 */
export function createNotifier({ config, db, settings, mintUuid = uuidv4, clock = () => new Date(), log = console }) {
  const mails = config.notifications?.mails ?? [];
  const reason = !mails.length
    ? 'the configuration lists no mails ("notifications")'
    : !settings.from
      ? 'EMAIL_FROM is not set'
      : !settings.baseUrl
        ? 'EMAIL_BASE_URL is not set'
        : invalidSetting(settings);
  const enabled = reason === null;
  const strip = (url) => url.replace(/\/+$/, '');

  async function addressOf(recipient, request) {
    if (recipient === 'abb') return settings.abb || null;
    if (recipient === 'technical') return settings.technical || null;
    if (!request.creatorUri) return null;
    const found = rows(await db.query(personEmailQuery({ personUri: request.creatorUri })));
    return found[0]?.email ?? null;
  }

  async function write(mail, { request, step }) {
    const intended = await addressOf(mail.to, request);
    if (!intended) {
      log.log(`No ${mail.to} address for change request ${request.uri}: no mail for step ${step.uri}`);
      return;
    }
    if (!isAddress(intended)) {
      log.warn(`The ${mail.to} address of change request ${request.uri} is not a single e-mail address: no mail for step ${step.uri}`);
      return;
    }
    const base = mail.to === 'requester' ? settings.baseUrl : settings.abbBaseUrl || settings.baseUrl;
    const values = { id: request.uuid, organisation: nameOf(request.targetName) };
    values.link = strip(base) + render(config.notifications.requestPath, values);
    let subject = oneLine(render(mail.subject, values));
    let text = render(mail.text, values);
    let to = intended;
    // Outside production: every mail goes to one address and names who it was meant for.
    if (settings.redirect) {
      to = settings.redirect;
      subject = `[${intended}] ${subject}`;
      text = `Intended recipient: ${intended}\n\n${text}`;
    }
    subject = cut(subject, SUBJECT_LIMIT);
    text = cut(text, TEXT_LIMIT);
    const uuid = mintUuid();
    await db.update(
      emailInsertQuery({
        mail: { uri: EMAIL_BASE + uuid, uuid, from: settings.from, to, subject, text, folder: settings.folder, stepUri: step.uri, created: clock() },
        graph: settings.graph,
      }),
    );
  }

  async function notify(event) {
    if (!enabled) return;
    let selected;
    try {
      selected = mailsFor(config, event);
    } catch (error) {
      log.error(`Selecting the mails for step ${event?.step?.uri} failed:`, error);
      return;
    }
    for (const mail of selected) {
      try {
        await write(mail, event);
      } catch (error) {
        log.error(`Writing the ${mail.to} mail for step ${event.step.uri} of ${event.request.uri} failed; it is not sent:`, error);
      }
    }
  }

  return { enabled, reason, notify };
}
