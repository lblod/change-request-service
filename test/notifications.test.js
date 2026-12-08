import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createNotifier, mailsFor, actorOf, render } from '../lib/notifications.js';
import { loadConfig } from '../lib/config.js';
import { SERVICE_AGENT, STEP_TYPE_KEYS, STATUS_KEYS } from '../constants.js';
import { parses } from './support/sparql.js';
import { model, config as baseConfig, URIS, NOW } from './support/fixtures.js';

// A list shaped like the one app-lokale-verkenner configures, with short texts: for the tests of
// how a mail is picked and written. The list the service ships is checked on its own below.
const NOTIFICATIONS = {
  requestPath: '/aanvragen/{{id}}',
  kinds: ['creation', 'change-event'],
  mails: [
    { step: 'indiening', to: 'requester', subject: 'Ingediend: {{organisation}}', text: ['Uw aanvraag is ingediend.', '', '{{link}}'] },
    { step: 'indiening', to: 'abb', subject: 'Nieuwe aanvraag: {{organisation}}', text: 'Te valideren: {{link}}' },
    { step: 'informatievraag', to: 'requester', subject: 'Vraag', text: '{{link}}' },
    { step: 'informatieantwoord', to: 'abb', subject: 'Antwoord', text: '{{link}}' },
    { status: 'afgehandeld', to: 'requester', subject: 'Goedgekeurd', text: '{{link}}' },
    { step: 'afkeuring', to: 'requester', subject: 'Afgekeurd', text: '{{link}}' },
    { step: 'betwisting', to: 'abb', subject: 'Betwist', text: '{{link}}' },
    { step: 'intrekking', by: 'requester', to: 'abb', subject: 'Ingetrokken', text: '{{link}}' },
    { step: 'intrekking', by: 'abb', to: 'requester', subject: 'Ingetrokken door ABB', text: '{{link}}' },
    { status: 'mislukt', kinds: ['edit', 'creation', 'change-event'], to: 'technical', subject: 'Mislukt: {{id}}', text: '{{link}}' },
  ],
};

/** Loads the fixture configuration with a notifications block, through loadConfig as the service does. */
const configWith = (notifications) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'crs-notifications-')), 'change-requests.json');
  const { notifications: _dropped, ...rest } = JSON.parse(JSON.stringify(baseConfig));
  fs.writeFileSync(file, JSON.stringify(notifications === undefined ? rest : { ...rest, notifications }));
  return loadConfig(file, model);
};
const config = configWith(NOTIFICATIONS);

const SETTINGS = {
  graph: 'http://mu.semte.ch/graphs/system/email',
  folder: 'http://data.lblod.info/id/mail-folders/2',
  from: 'Agentschap Binnenlands Bestuur Vlaanderen <noreply-binnenland@vlaanderen.be>',
  abb: 'loket@abb.example',
  technical: 'tech@example.org',
  redirect: '',
  baseUrl: 'https://lokaal.example/',
  abbBaseUrl: 'https://abb.example',
};
const REQUEST = {
  uri: 'http://data.lblod.info/id/change-requests/11111111-1111-4111-8111-111111111111',
  uuid: '11111111-1111-4111-8111-111111111111',
  kind: 'change-event',
  targetName: 'Stad Aalst',
  creatorUri: URIS.person,
  actorUri: URIS.org,
};
const stepOf = (type, status, by = 'requester', agent = by === 'abb' ? URIS.personAbb : URIS.person) => ({
  uri: `http://data.lblod.info/id/change-request-actions/${type}`,
  type,
  status,
  ...(by === 'service' ? { agent: SERVICE_AGENT } : { agent, organisation: by === 'abb' ? URIS.abb : URIS.org }),
});

/** A stand-in for the triplestore: the e-mail addresses of persons, and the mails written. */
const mailDb = ({ addresses = { [URIS.person]: 'jan@aalst.example' }, failUpdates = 0 } = {}) => {
  const mails = [];
  const queries = [];
  let failed = 0;
  return {
    mails,
    queries,
    async query(q) {
      parses(q);
      queries.push(q);
      const person = q.match(/<([^>]+)> foaf:email \?email/)?.[1];
      const email = addresses[person];
      return { results: { bindings: email ? [{ email: { value: email } }] : [] } };
    },
    async update(q) {
      parses(q);
      if (failed++ < failUpdates) throw new Error('the triplestore said no');
      const field = (predicate) => q.match(new RegExp(`${predicate} """([\\s\\S]*?)"""`))?.[1];
      mails.push({
        to: field('nmo:emailTo'),
        from: field('nmo:messageFrom'),
        subject: field('nmo:messageSubject'),
        text: field('nmo:plainTextMessageContent'),
        folder: q.match(/nmo:isPartOf <([^>]+)>/)?.[1],
        step: q.match(/dct:references <([^>]+)>/)?.[1],
        graph: q.match(/GRAPH <([^>]+)>/)?.[1],
        update: q,
      });
    },
  };
};
const silent = { log() {}, warn() {}, error() {} };
const notifier = (db, { settings = {}, withConfig = config, log = silent } = {}) =>
  createNotifier({ config: withConfig, db, settings: { ...SETTINGS, ...settings }, mintUuid: () => '22222222-2222-4222-8222-222222222222', clock: () => NOW, log });

test('who gets a mail at which step: the requester and ABB hear of each other\'s steps, a failed apply goes to the technical address', () => {
  const recipients = (step, request = REQUEST) => mailsFor(config, { request, step }).map((mail) => mail.to);
  assert.deepEqual(recipients(stepOf('indiening', 'ingediend')), ['requester', 'abb']);
  assert.deepEqual(recipients(stepOf('informatievraag', 'informatie-gevraagd', 'abb')), ['requester']);
  assert.deepEqual(recipients(stepOf('informatieantwoord', 'ingediend')), ['abb']);
  assert.deepEqual(recipients(stepOf('afhandeling', 'afgehandeld', 'service')), ['requester'], 'approved and applied');
  assert.deepEqual(recipients(stepOf('hertoepassing', 'afgehandeld', 'abb')), ['requester'], 'applied after a retry');
  assert.deepEqual(recipients(stepOf('afkeuring', 'afgekeurd', 'abb')), ['requester']);
  assert.deepEqual(recipients(stepOf('betwisting', 'ingediend')), ['abb']);
  assert.deepEqual(recipients(stepOf('intrekking', 'ingetrokken')), ['abb'], 'the requester withdraws');
  assert.deepEqual(recipients(stepOf('intrekking', 'ingetrokken', 'abb')), ['requester'], 'ABB withdraws');
  assert.deepEqual(recipients(stepOf('intrekking', 'ingetrokken', 'service')), [], 'withdrawn for a newer request: not in this list');
  assert.deepEqual(recipients(stepOf('afhandeling', 'mislukt', 'service')), ['technical']);
  assert.deepEqual(recipients(stepOf('hertoepassing', 'mislukt')), ['technical']);
  assert.deepEqual(recipients(stepOf('goedkeuring', 'goedgekeurd', 'abb')), [], 'the decision itself: the afhandeling that follows is what is told');
  const edit = { ...REQUEST, kind: 'edit' };
  assert.deepEqual(recipients(stepOf('hertoepassing', 'afgehandeld'), edit), [], 'an edit is not part of the validation flow');
  assert.deepEqual(recipients(stepOf('intrekking', 'ingetrokken'), edit), []);
  assert.deepEqual(recipients(stepOf('afhandeling', 'mislukt', 'service'), edit), ['technical'], 'but its failed apply is reported');
  // What ABB changes itself has no validation flow: whatever happens to such a request later (it
  // waited for a review of its conflicts, or its apply failed and ABB took it up again), neither
  // the person who submitted it nor ABB's mailbox is mailed.
  const own = { ...REQUEST, actorUri: URIS.abb, creatorUri: URIS.personAbb };
  for (const step of [stepOf('indiening', 'ingediend', 'abb'), stepOf('informatievraag', 'informatie-gevraagd', 'abb'), stepOf('informatieantwoord', 'ingediend', 'abb'), stepOf('afhandeling', 'afgehandeld', 'service'), stepOf('hertoepassing', 'afgehandeld', 'abb'), stepOf('afkeuring', 'afgekeurd', 'abb'), stepOf('betwisting', 'ingediend', 'abb'), stepOf('intrekking', 'ingetrokken', 'abb')]) {
    assert.deepEqual(recipients(step, own), [], `ABB's own request: ${step.type}`);
  }
  assert.deepEqual(recipients(stepOf('afhandeling', 'mislukt', 'service'), own), ['technical']);
});

// The table of the README, against the list the service ships (config/change-requests.json, the
// copy of app-lokale-verkenner's) and with the addresses the mails are written to: the person who
// submitted, whoever took the step; ABB's mailbox; the technical address.
const SUBMITTER = 'jan@aalst.example';
const ABB_MAILBOX = 'loket@abb.example';
const TECHNICAL = 'tech@example.org';
const EVERYONE = { [URIS.person]: SUBMITTER, [URIS.personB]: 'colleague@aalst.example', [URIS.personAbb]: 'piet@abb.example' };
const colleague = (type, status) => stepOf(type, status, 'requester', URIS.personB);
const TABLE = [
  ['a request is submitted', stepOf('indiening', 'ingediend'), [SUBMITTER, ABB_MAILBOX]],
  ['ABB asks for more information', stepOf('informatievraag', 'informatie-gevraagd', 'abb'), [SUBMITTER]],
  ['the requester answers', stepOf('informatieantwoord', 'ingediend'), [ABB_MAILBOX]],
  ['a colleague of the requester answers', colleague('informatieantwoord', 'ingediend'), [ABB_MAILBOX]],
  ['ABB approves and the change is applied', stepOf('afhandeling', 'afgehandeld', 'service'), [SUBMITTER]],
  ['ABB applies it again after a failed apply', stepOf('hertoepassing', 'afgehandeld', 'abb'), [SUBMITTER]],
  ['a colleague of the requester applies it again', colleague('hertoepassing', 'afgehandeld'), [SUBMITTER]],
  ['ABB rejects', stepOf('afkeuring', 'afgekeurd', 'abb'), [SUBMITTER]],
  ['the requester contests', stepOf('betwisting', 'ingediend'), [ABB_MAILBOX]],
  ['a colleague of the requester contests', colleague('betwisting', 'ingediend'), [ABB_MAILBOX]],
  ['the requester withdraws', stepOf('intrekking', 'ingetrokken'), [ABB_MAILBOX]],
  ['a colleague of the requester withdraws', colleague('intrekking', 'ingetrokken'), [ABB_MAILBOX]],
  ['ABB withdraws', stepOf('intrekking', 'ingetrokken', 'abb'), [SUBMITTER]],
  ['the service withdraws it for a newer request', stepOf('intrekking', 'ingetrokken', 'service'), []],
  ['an approved request cannot be applied', stepOf('afhandeling', 'mislukt', 'service'), [TECHNICAL]],
  ['a re-apply fails', stepOf('hertoepassing', 'mislukt', 'abb'), [TECHNICAL]],
];
const FAILED = (step) => step.status === 'mislukt';

test('the list the service ships mails as the table says, for a creation and a change event: the person who submitted, ABB or the technical address', async () => {
  assert.ok(baseConfig.notifications?.mails.length, 'the shipped configuration lists mails');
  for (const kind of ['creation', 'change-event']) {
    for (const [when, step, expected] of TABLE) {
      const db = mailDb({ addresses: EVERYONE });
      await notifier(db, { withConfig: baseConfig }).notify({ request: { ...REQUEST, kind }, step });
      assert.deepEqual(db.mails.map((mail) => mail.to), expected, `${kind}: ${when}`);
    }
  }
});

test('the list the service ships mails nobody about an edit; a failed apply still reaches the technical address', async () => {
  for (const [when, step] of TABLE) {
    const db = mailDb({ addresses: EVERYONE });
    await notifier(db, { withConfig: baseConfig }).notify({ request: { ...REQUEST, kind: 'edit' }, step });
    assert.deepEqual(db.mails.map((mail) => mail.to), FAILED(step) ? [TECHNICAL] : [], when);
  }
});

// What ABB requested itself: ABB takes every step on it, and none of them is part of a validation
// flow. The person at ABB who submitted it has an address here, as the login would store one;
// neither that person nor ABB's mailbox gets a mail, only the technical address when an apply fails.
const OWN_STEPS = [
  ['it waits for a review of its conflicts', stepOf('indiening', 'ingediend', 'abb')],
  ['ABB asks for more information', stepOf('informatievraag', 'informatie-gevraagd', 'abb')],
  ['ABB answers', stepOf('informatieantwoord', 'ingediend', 'abb')],
  ['it is approved and applied', stepOf('afhandeling', 'afgehandeld', 'service')],
  ['ABB applies it again after a failed apply', stepOf('hertoepassing', 'afgehandeld', 'abb')],
  ['ABB rejects it', stepOf('afkeuring', 'afgekeurd', 'abb')],
  ['ABB contests the rejection', stepOf('betwisting', 'ingediend', 'abb')],
  ['ABB withdraws it', stepOf('intrekking', 'ingetrokken', 'abb')],
  ['its apply fails', stepOf('afhandeling', 'mislukt', 'service')],
  ['a re-apply fails', stepOf('hertoepassing', 'mislukt', 'abb')],
];

test('the list the service ships mails nobody about what ABB requested itself, whatever happens to it: only the technical address, of a failed apply', async () => {
  const abbOwn = { ...REQUEST, actorUri: URIS.abb, creatorUri: URIS.personAbb };
  for (const kind of ['creation', 'change-event', 'edit']) {
    for (const [when, step] of OWN_STEPS) {
      const db = mailDb({ addresses: EVERYONE });
      await notifier(db, { withConfig: baseConfig }).notify({ request: { ...abbOwn, kind }, step });
      assert.deepEqual(db.mails.map((mail) => mail.to), FAILED(step) ? [TECHNICAL] : [], `ABB's own ${kind}: ${when}`);
      assert.equal(db.queries.length, 0, 'the address of the person at ABB is not even looked up');
    }
  }
});

test('who took a step: the service, ABB, or the requester', () => {
  assert.equal(actorOf(stepOf('afhandeling', 'afgehandeld', 'service'), config), 'service');
  assert.equal(actorOf(stepOf('afkeuring', 'afgekeurd', 'abb'), config), 'abb');
  assert.equal(actorOf(stepOf('betwisting', 'ingediend'), config), 'requester');
});

test('a mail is written into the outbox as deliver-email-service reads it, with the link for its recipient', async () => {
  const db = mailDb();
  await notifier(db).notify({ request: REQUEST, step: stepOf('indiening', 'ingediend') });
  assert.equal(db.mails.length, 2);
  const [toRequester, toAbb] = db.mails;
  assert.deepEqual(
    { to: toRequester.to, from: toRequester.from, subject: toRequester.subject, text: toRequester.text, folder: toRequester.folder, step: toRequester.step, graph: toRequester.graph },
    {
      to: 'jan@aalst.example',
      from: SETTINGS.from,
      subject: 'Ingediend: Stad Aalst',
      text: `Uw aanvraag is ingediend.\n\nhttps://lokaal.example/aanvragen/${REQUEST.uuid}`,
      folder: SETTINGS.folder,
      step: stepOf('indiening').uri,
      graph: SETTINGS.graph,
    },
  );
  assert.ok(toRequester.update.includes('a nmo:Email ;') && toRequester.update.includes(`dct:creator <${SERVICE_AGENT}>`) && toRequester.update.includes('dct:created "2026-11-03T10:12:00.000Z"^^xsd:dateTime'));
  assert.ok(toRequester.update.includes('mu:uuid """22222222-2222-4222-8222-222222222222"""') && toRequester.update.includes('<http://data.lblod.info/id/emails/22222222-2222-4222-8222-222222222222>'));
  assert.equal(toAbb.to, 'loket@abb.example');
  assert.equal(toAbb.text, `Te valideren: https://abb.example/aanvragen/${REQUEST.uuid}`, 'ABB reaches the frontend on its own host');
  assert.ok(db.queries[0].includes(`<${URIS.person}> foaf:email ?email`), 'the address of the person who submitted, looked up when the mail is made');
  const oneHost = mailDb();
  await notifier(oneHost, { settings: { abbBaseUrl: '' } }).notify({ request: REQUEST, step: stepOf('betwisting', 'ingediend') });
  assert.equal(oneHost.mails[0].text, `https://lokaal.example/aanvragen/${REQUEST.uuid}`, 'without a host of its own ABB gets the same link');
});

test('a name with line breaks cannot break a subject: it is written on one line', async () => {
  const db = mailDb();
  await notifier(db).notify({ request: { ...REQUEST, targetName: 'Stad\r\nAalst\nBcc: eve@example.org\t ' }, step: stepOf('indiening', 'ingediend') });
  assert.deepEqual(db.mails.map((mail) => mail.subject), ['Ingediend: Stad Aalst Bcc: eve@example.org', 'Nieuwe aanvraag: Stad Aalst Bcc: eve@example.org']);
});

test('a long name is cut and hidden characters are left out: a mail stays under the size sparql-parser stores as a file', async () => {
  const db = mailDb();
  const long = `AGB ${'x'.repeat(9000)}`;
  await notifier(db, { withConfig: baseConfig, settings: { redirect: 'test@example.org' } }).notify({ request: { ...REQUEST, targetName: long }, step: stepOf('indiening', 'ingediend') });
  assert.equal(db.mails.length, 2);
  for (const mail of db.mails) {
    assert.ok(mail.subject.length <= 250 && mail.text.length <= 3500, `subject ${mail.subject.length}, text ${mail.text.length}`);
    assert.ok(mail.update.length < 4096, 'the whole update, so each literal in it');
    assert.ok(mail.text.includes(`AGB ${'x'.repeat(195)}…`), 'the name is cut at 200 characters and says so');
    assert.ok(mail.text.includes(`/aanvragen/${REQUEST.uuid}`), 'the link is still there');
  }
  const hidden = mailDb();
  await notifier(hidden).notify({ request: { ...REQUEST, targetName: 'Stad\u202E tslaA\u200B\u0007 (test)' }, step: stepOf('indiening', 'ingediend') });
  assert.equal(hidden.mails[0].subject, 'Ingediend: Stad tslaA (test)', 'no right-to-left override, zero-width space or control character');
  const wordy = configWith({ requestPath: '/aanvragen/{{id}}', mails: [{ step: 'indiening', to: 'abb', subject: 'S '.repeat(300), text: 'T'.repeat(9000) }] });
  const cutDb = mailDb();
  await notifier(cutDb, { withConfig: wordy }).notify({ request: REQUEST, step: stepOf('indiening', 'ingediend') });
  assert.deepEqual([cutDb.mails[0].subject.length, cutDb.mails[0].text.length, cutDb.mails[0].text.endsWith('…')], [250, 3500, true], 'a text of the configuration is cut too');
});

test('a recipient without an address gets no mail; the other mails of the step are still written', async () => {
  const noPerson = mailDb({ addresses: {} });
  await notifier(noPerson).notify({ request: REQUEST, step: stepOf('indiening', 'ingediend') });
  assert.deepEqual(noPerson.mails.map((mail) => mail.to), ['loket@abb.example'], 'the person has no address: only ABB is told');
  const noAbb = mailDb();
  await notifier(noAbb, { settings: { abb: '', technical: '' } }).notify({ request: REQUEST, step: stepOf('indiening', 'ingediend') });
  assert.deepEqual(noAbb.mails.map((mail) => mail.to), ['jan@aalst.example']);
  await notifier(noAbb, { settings: { abb: '', technical: '' } }).notify({ request: REQUEST, step: stepOf('afhandeling', 'mislukt', 'service') });
  assert.equal(noAbb.mails.length, 1, 'no technical address: a failed apply mails nobody');
  for (const address of ['jan@aalst.example, eve@example.org', 'jan@aalst.example\nBcc: eve@example.org', 'Jan <jan@aalst.example>', 'geen adres', 'jan@aalst.example:eve@example.org', 'lijst:eve@example.org', 'jan@aalst@example.org', '[jan]@aalst.example', `${'j'.repeat(250)}@aalst.example`]) {
    const odd = mailDb({ addresses: { [URIS.person]: address } });
    await notifier(odd).notify({ request: REQUEST, step: stepOf('afkeuring', 'afgekeurd', 'abb') });
    assert.equal(odd.mails.length, 0, `not one address: ${JSON.stringify(address)}`);
  }
});

test('with a redirect address every mail goes there and names who it was meant for', async () => {
  const db = mailDb();
  await notifier(db, { settings: { redirect: 'test@example.org' } }).notify({ request: REQUEST, step: stepOf('indiening', 'ingediend') });
  assert.deepEqual(db.mails.map((mail) => mail.to), ['test@example.org', 'test@example.org']);
  assert.equal(db.mails[0].subject, '[jan@aalst.example] Ingediend: Stad Aalst');
  assert.ok(db.mails[0].text.startsWith('Intended recipient: jan@aalst.example\n\nUw aanvraag is ingediend.'));
  assert.equal(db.mails[1].subject, '[loket@abb.example] Nieuwe aanvraag: Stad Aalst');
  const failed = mailDb();
  await notifier(failed, { settings: { redirect: 'test@example.org' } }).notify({ request: REQUEST, step: stepOf('afhandeling', 'mislukt', 'service') });
  assert.deepEqual(failed.mails.map((mail) => [mail.to, mail.subject]), [['test@example.org', `[tech@example.org] Mislukt: ${REQUEST.uuid}`]], 'the mail of a failed apply is redirected like the others');
  const direct = mailDb();
  await notifier(direct).notify({ request: REQUEST, step: stepOf('afhandeling', 'mislukt', 'service') });
  assert.deepEqual(direct.mails.map((mail) => mail.to), ['tech@example.org'], 'without a redirect it goes to the technical address, not to ABB');
});

test('nothing is sent without mails in the configuration, a sender or the address of the frontend', async () => {
  const event = { request: REQUEST, step: stepOf('indiening', 'ingediend') };
  for (const [options, reason] of [
    [{ withConfig: configWith(undefined) }, /lists no mails/],
    [{ withConfig: configWith({ requestPath: '/aanvragen/{{id}}', mails: [] }) }, /lists no mails/],
    [{ settings: { from: '' } }, /EMAIL_FROM/],
    [{ settings: { baseUrl: '' } }, /EMAIL_BASE_URL/],
  ]) {
    const db = mailDb();
    const made = notifier(db, options);
    assert.equal(made.enabled, false);
    assert.match(made.reason, reason);
    await made.notify(event);
    assert.equal(db.mails.length + db.queries.length, 0, 'the triplestore is not asked anything');
  }
  assert.deepEqual([notifier(mailDb()).enabled, notifier(mailDb()).reason], [true, null]);
});

test('nothing is sent while a setting cannot be used: an address with a name or a list, a frontend that is no web address', async () => {
  const event = { request: REQUEST, step: stepOf('indiening', 'ingediend') };
  for (const [settings, reason] of [
    [{ abb: 'ABB <loket@abb.example>' }, /EMAIL_TO_ABB must be one e-mail address, without a name/],
    [{ abb: 'loket@abb.example, tweede@abb.example' }, /EMAIL_TO_ABB must be one e-mail address/],
    [{ technical: 'tech@example.org;ops@example.org' }, /EMAIL_TO_TECHNICAL must be one e-mail address/],
    [{ redirect: 'test' }, /EMAIL_REDIRECT_TO must be one e-mail address/],
    [{ redirect: 'Test <test@example.org>' }, /EMAIL_REDIRECT_TO must be one e-mail address/],
    [{ from: 'Agentschap Binnenlands Bestuur' }, /EMAIL_FROM must be an e-mail address, or a name with the address between < and >/],
    [{ from: 'ABB <noreply@abb.example>, <eve@example.org>' }, /EMAIL_FROM must be/],
    [{ baseUrl: 'lokaal.example' }, /EMAIL_BASE_URL must be the address of the frontend/],
    [{ abbBaseUrl: 'abb.example/verkenner' }, /EMAIL_BASE_URL_ABB must be the address of the frontend/],
  ]) {
    const db = mailDb();
    const made = notifier(db, { settings });
    assert.equal(made.enabled, false, JSON.stringify(settings));
    assert.match(made.reason, reason);
    await made.notify(event);
    assert.equal(db.mails.length + db.queries.length, 0, 'a redirect that cannot be used never lets a mail through to its real recipient');
  }
  for (const settings of [{ from: 'noreply@abb.example' }, { abb: '', technical: '' }, { baseUrl: 'http://localhost:4200' }, { abbBaseUrl: 'https://abb.example/verkenner/' }]) {
    assert.equal(notifier(mailDb(), { settings }).reason, null, JSON.stringify(settings));
  }
});

test('a mail that cannot be written is logged and lost; the step is not failed and the next mail is still written', async () => {
  const errors = [];
  const db = mailDb({ failUpdates: 1 });
  await notifier(db, { log: { ...silent, error: (...args) => errors.push(args) } }).notify({ request: REQUEST, step: stepOf('indiening', 'ingediend') });
  assert.deepEqual(db.mails.map((mail) => mail.to), ['loket@abb.example'], 'the first write failed, the second went through');
  assert.equal(errors.length, 1);
  assert.match(errors[0][0], /Writing the requester mail .* failed; it is not sent/);
  const broken = { query: async () => { throw new Error('down'); }, update: async () => { throw new Error('down'); } };
  await notifier(broken).notify({ request: REQUEST, step: stepOf('indiening', 'ingediend') });
  await notifier(mailDb()).notify({ request: REQUEST, step: undefined });
});

test('placeholders: the link, the name of the organisation and the id; a missing name leaves a gap, not "undefined"', () => {
  assert.equal(render('{{organisation}}: {{ link }} ({{id}})', { organisation: 'Stad Aalst', link: 'https://x/1', id: '1' }), 'Stad Aalst: https://x/1 (1)');
  assert.equal(render('Aanvraag {{organisation}}', {}), 'Aanvraag ');
});

test('the notifications block is checked at start-up: a typo in a field name, a step, a status, a recipient or a placeholder stops the service', () => {
  const block = (change) => ({ requestPath: '/aanvragen/{{id}}', mails: [{ step: 'indiening', to: 'abb', subject: 'S', text: 'T', ...change }] });
  const loaded = configWith({ ...block({ text: ['een', 'twee'] }), kinds: ['creation'] });
  assert.equal(loaded.notifications.mails[0].text, 'een\ntwee', 'lines become one text');
  assert.deepEqual(loaded.notifications.mails[0].kinds, ['creation'], 'the kinds of the block');
  assert.deepEqual(configWith(block({ kinds: ['edit'] })).notifications.mails[0].kinds, ['edit'], 'its own kinds');
  assert.deepEqual(configWith(block({})).notifications.mails[0].kinds, ['edit', 'creation', 'change-event'], 'no kinds: every kind');
  assert.deepEqual(configWith(block({ step: undefined, status: 'mislukt' })).notifications.mails[0].status, 'mislukt');
  for (const [change, message] of [
    [{ step: 'indienning' }, /"step" must be one of indiening, informatievraag, informatieantwoord, afhandeling, afkeuring, betwisting, intrekking, hertoepassing$/],
    [{ step: 'wijziging' }, /"step" must be one of/],
    [{ step: 'goedkeuring' }, /"step" must be one of/],
    [{ status: 'klaar' }, /"status" must be one of ingediend, informatie-gevraagd, afgehandeld, afgekeurd, ingetrokken, mislukt$/],
    [{ step: undefined, status: 'goedgekeurd' }, /"status" must be one of/],
    [{ bij: 'requester' }, /unknown field "bij"; a mail holds step, status, by, kinds, to, subject, text/],
    [{ kind: ['creation'] }, /unknown field "kind"/],
    [{ step: undefined }, /must name a "step", a "status" or both/],
    [{ by: 'gemeente' }, /"by" must be one of requester, abb, service/],
    [{ to: 'iedereen' }, /"to" must be one of requester, abb, technical/],
    [{ to: undefined }, /"to" must be one of/],
    [{ kinds: ['aanvraag'] }, /"kinds" must list kinds of request/],
    [{ kinds: [] }, /"kinds" must list kinds of request/],
    [{ subject: '' }, /"subject" must be one line of text/],
    [{ subject: 'een\ntwee' }, /"subject" must be one line of text/],
    [{ text: '' }, /"text" must be a text, or an array of its lines/],
    [{ text: ['een', 2] }, /"text" must be a text/],
    [{ text: 'Zie {{url}}' }, /unknown placeholder \{\{url\}\}/],
    [{ subject: '{{naam}}' }, /unknown placeholder \{\{naam\}\}/],
  ]) {
    assert.throws(() => configWith(block(change)), message, JSON.stringify(change));
  }
  for (const requestPath of [undefined, 'aanvragen/{{id}}', '/aanvragen', '/aanvragen/{{uuid}}', '/aan vragen/{{id}}', '/{{organisation}}/{{id}}']) {
    assert.throws(() => configWith({ requestPath, mails: [] }), /"requestPath" must be the path of a request in the frontend/, String(requestPath));
  }
  assert.throws(() => configWith({ requestPath: '/aanvragen/{{id}}' }), /must be \{ requestPath, kinds, mails/);
  assert.throws(() => configWith({ requestPath: '/aanvragen/{{id}}', kinds: ['x'], mails: [] }), /"kinds" must list kinds of request/);
  assert.throws(() => configWith({ requestPath: '/aanvragen/{{id}}', mails: ['mail'] }), /mail 1 must be/);
  assert.throws(() => configWith({ requestPath: '/aanvragen/{{id}}', mails: [], kind: ['creation'] }), /unknown field "kind"; it holds requestPath, kinds, mails/);
  // Every step and outcome the check admits is one the service reports (lib/change-requests.js):
  // the steps but the goedkeuring, whose afhandeling is reported, and the statuses they lead to.
  assert.deepEqual(STEP_TYPE_KEYS.filter((key) => { try { configWith(block({ step: key })); return false; } catch { return true; } }), ['goedkeuring']);
  assert.deepEqual(STATUS_KEYS.filter((key) => { try { configWith(block({ step: undefined, status: key })); return false; } catch { return true; } }), ['goedgekeurd']);
  assert.equal(configWith(undefined).notifications, undefined, 'the block is optional');
});
