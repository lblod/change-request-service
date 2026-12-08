# change-request-service

Every edit of organisation data in app-lokale-verkenner is a **change request**. The frontend sends the new
state of a group of records. This service checks it, keeps it as history, and applies it to the
organisation data: at once when that is safe, or after ABB approves it.

Built on [mu-javascript-template](https://github.com/mu-semtech/mu-javascript-template) 1.9.1.
Detail lives in `docs/`: [API](docs/api.md), [what is stored](docs/data-model.md),
[authorization](docs/authorization.md), [development](docs/development.md).

## In short

- **One write path.** Nobody writes organisation data directly, not even ABB. The resource routes
  are read-only. This service is the only writer, through a sparql-parser scope. No sudo.
- **A request tells a story.** It carries a trail of steps (indiening, informatievraag,
  informatieantwoord, goedkeuring, afhandeling, afkeuring, betwisting, intrekking, hertoepassing):
  who did what, when, and under which rule. Its status follows its last step, and is set only once
  what the step wrote is read back.
- **Edits apply at once, registrations wait.** An organisation's edit of its own data is applied
  right away; nothing waits. A request to register a new organisation or a veranderingsgebeurtenis
  waits for ABB, who approves it, rejects it with a reason or asks the requester for information;
  the requester answers, or contests a rejection. What ABB requests itself is applied at once,
  unless it conflicts with a newer value: then it waits for ABB's goedkeuring like any other.
- **The other side is told by e-mail.** When a step is stored on a request that waits, the service
  writes the mails the configuration lists for it: the person who submitted the request hears of
  ABB's steps, ABB of the requester's, a technical address of a failed apply. A mail holds the
  status, the next step and a link to the request. What is applied at once mails nobody.
- **Edits are history, not requests to act on.** They are kept, with every value they changed, but
  the list leaves them out unless asked (`filter[kind]=edit`); an edit that changes nothing is not
  stored at all.
- **Each form changes its own fields only.** Per aggregate the configuration says which fields of
  an organisation it may change: the kerngegevens not the werkingsgebied, the juridische vorm or the
  bijkomende kwalificaties (those change through a veranderingsgebeurtenis), a vestiging only the
  sites. A request registers only the organisation types the service registers, as the resource
  type configured for them, with exactly one oprichting, and a KBO number nobody holds: checked at
  submission, at approval and when a rejection is contested, under a lock per number.
- **Stale forms are refused.** With every update the frontend sends the values its form started
  from. A field somebody else changed in the meantime is a conflict: an edit with a conflict is
  refused (409) so the form reloads; a request that waits shows its conflicts to ABB, who
  overrides them knowingly or not at all.
- **The request is the history.** It keeps the proposed version of every record, the values the
  form started from, and the values an approval replaced. Nothing is copied between graphs.
- **No second model.** The service reads the same `config/resources/*.json` files as mu-cl-resources.

```mermaid
sequenceDiagram
  participant F as frontend-lokale-verkenner
  participant S as change-request-service
  participant P as sparql-parser
  F->>S: POST /change-requests: new state of one aggregate, with the values the form started from
  S->>P: who is logged in? what do the records hold now?
  S->>S: may this organisation submit this? which fields really change? any conflict?
  alt an edit with a conflict
    S-->>F: 409 with the conflicts: nothing saved, the form reloads
  else
    S->>P: write the request, its indiening step and the proposed versions (change-requests graph), read them back
    alt an edit, or ABB's own request without a conflict
      S->>P: apply to the organisation data (organisation graph): goedkeuring and afhandeling by the service
      S->>P: read back what the apply wrote, then set the status
      S-->>F: 201, status afgehandeld
    else a registration by an organisation, or ABB's own with a conflict
      S-->>F: 201, status ingediend: the request waits for ABB
    end
  end
```

## Words used here

| Word | Meaning |
| --- | --- |
| Aggregate | A group of records that is edited together: the kerngegevens of an organisation, one vestiging with its address and contact points, a new organisation with its identifiers, site and founding event, a veranderingsgebeurtenis with its decision. Its kind says what it is: an `edit`, a `creation` or a `change-event`. Configured, see [Configuration](#configuration). |
| Target | The organisation a request is about; for a creation, the organisation it would register, which exists in the request only until ABB approves it. |
| Requesting organisation | The organisation the user is logged in for. It may edit itself and register events about itself; a gemeente, OCMW, provincie or AVI may request the organisations it manages ("Wie beheert"); ABB may do everything. |
| Step | Something done to a request: indiening, informatievraag, informatieantwoord, goedkeuring, afhandeling, afkeuring, betwisting, intrekking, hertoepassing. Stored as a `cr:Action`. |
| Proposed version | The new state of one record inside a request: only the fields it changes. |
| Base | The value a field had when the form was loaded. The frontend sends it with the proposal. |
| Record state | The values some fields of a record had at one moment: what a form started from, or what an approval replaced. |
| Conflict | A field where the proposal disagrees with the current value, and the current value is no longer what the form started from. |
| Competing request | Another pending request that proposes something else for the same field. |

## The life of a request

```mermaid
stateDiagram-v2
  [*] --> ingediend: indiening
  state "informatie-gevraagd" as informatie_gevraagd
  ingediend --> informatie_gevraagd: informatievraag (ABB, with a question)
  informatie_gevraagd --> ingediend: informatieantwoord (the requester, with the answer)
  ingediend --> goedgekeurd: goedkeuring (ABB, or the service for an edit or ABB's own request)
  goedgekeurd --> afgehandeld: afhandeling (the service applies it, with the goedkeuring)
  goedgekeurd --> mislukt: afhandeling whose apply failed
  ingediend --> afgekeurd: afkeuring (ABB, with a reason)
  informatie_gevraagd --> afgekeurd: afkeuring
  afgekeurd --> ingediend: betwisting (the requester, with a reason)
  ingediend --> ingetrokken: intrekking (the requester, ABB, or the service when a newer request replaces it)
  informatie_gevraagd --> ingetrokken: intrekking
  mislukt --> afgehandeld: hertoepassing
  mislukt --> afgekeurd: afkeuring
  mislukt --> ingetrokken: intrekking
  afgehandeld --> [*]
  ingetrokken --> [*]
```

- **Submit** (`POST /change-requests`): the service checks the policy, works out which fields really
  change, and writes the request. An edit, or what ABB requests itself, is applied in the same
  breath: a goedkeuring by the service and the afhandeling that applies it. A registration by an
  organisation stays `ingediend` and waits for ABB. An edit with a conflict is refused (409)
  before anything is written.
- **Validate** (`POST /change-requests/:id/steps`): ABB approves (its goedkeuring plus the
  service's afhandeling, in one update), rejects with a reason, or asks the requester for
  information; the requester answers, which sends the request back into validation, or contests a
  rejection with a reason, which does the same. Before an approval the conflicts are checked again
  against the current data; ABB approves with the token of the conflicts it reviewed, so it never
  overrides a change it did not see. The requester can withdraw its own request. Nothing amends a
  pending request: it is answered, contested or withdrawn.
- **Replace**: a request that is applied withdraws the older pending requests of the same
  organisation whose every field it rewrote (the service takes the intrekking and records
  `dct:isReplacedBy`).
- **Fail and retry**: the apply is one SPARQL update, idempotent but not one transaction:
  sparql-parser sends it in several requests and does not always report one that failed. So the
  service reads back what the apply wrote and only then sets the status, adding the new status
  before it removes the old one. An apply that fails or comes back incomplete is run once more;
  when that fails too the failure is kept as an afhandeling with status `mislukt` and an error (the
  goedkeuring stays), and a hertoepassing, by ABB or the organisation that submitted the request,
  applies the stored versions again. A submission is read back the same way.
- An edit takes none of the validation steps: after a failed apply only a hertoepassing or an
  intrekking.
- `afgehandeld` and `ingetrokken` are final; `afgekeurd` is not, since a rejection can be contested.

## Finding conflicts

For every single-valued field of an update, with base **B** (what the form showed), proposal **P**
and current value **C** (what the record holds now):

```mermaid
flowchart TD
  K[Field of an update] --> Q1{P = B ?}
  Q1 -- yes --> N1["Not written: the user did not change it"]
  Q1 -- no --> Q2{C = B ?}
  Q2 -- yes --> W[Written]
  Q2 -- no --> Q3{C = P ?}
  Q3 -- yes --> N2["Not written: already so"]
  Q3 -- no --> X["A conflict: an edit is refused, a request that waits shows it to ABB"]
```

- **Lists merge.** A to-many relationship or a set attribute adds what the user added and removes
  what the user removed; what others changed stays. Two pages that each add a vestiging both get
  theirs. Lists never conflict.
- **Deletes** conflict on a field someone set on the record since the page loaded it, and on a link
  someone made to the record since it was submitted.
- **No base, no conflict.** A field without a base starts from the current value: written when it
  differs, never a conflict.
- **Checked again later.** A request that waits shows its conflicts live on every read, and ABB's
  approval checks them once more. Values compare by their type (dates, numbers, language strings).
- **One at a time per organisation.** An in-process lock serialises submits and steps on the same
  target, so the second one reads what the first one applied. One service instance only.

## API at a glance

| Call | What it does |
| --- | --- |
| `POST /change-requests` | Submit the new state of one aggregate: an edit (201, status `afgehandeld`, or 409 with its conflicts; 200 and nothing stored when it changes nothing), a new organisation or a veranderingsgebeurtenis (201, status `ingediend`: it waits for ABB). |
| `GET /change-requests?filter[kind]=&filter[mine]=true&filter[requester]=&filter[target]=&filter[target-classification]=&filter[status]=&filter[created][gte]=&sort=&page[number]=&page[size]=` | The requests that go through validation (creations and change events; edits only with `filter[kind]=edit`), everyone who is logged in sees all, oldest first, paged and filtered. |
| `GET /change-requests/:id` | One request with its steps, the operations it submitted, its live conflicts and competing requests. |
| `POST /change-requests/:id/steps` | A step: `goedkeuring`, `afkeuring` or `informatievraag` (ABB), `informatieantwoord` or `betwisting` (the requester), `intrekking` (requester or ABB), `hertoepassing` (after a failed apply, requester or ABB). |
| `GET /change-requests/permissions?target=` | Whether the logged-in organisation may edit the target and register events about it, whether it decides; without `target`, which organisations it may request. |

A request body carries an aggregate, a target and ordered JSON:API operations; each update may
carry its base in `meta.base`:

```json
{ "data": { "type": "change-requests",
    "attributes": { "aggregate": "organization-core-data", "operations": [
      { "op": "update", "data": { "type": "administrative-units", "id": "9a01…",
          "attributes": { "name": "Stad Aalst" },
          "meta": { "base": { "attributes": { "name": "Aalst" } } } } } ] },
    "relationships": { "target": { "data": { "type": "organizations", "id": "9a01…" } } } } }
```

Rules in one breath: every id a request operates on, and every id it links inside the aggregate,
must belong to the target's aggregate; an organisation is only ever updated, and only the target
itself, while another organisation may be linked (a membership's `member`, a merger's result) but
never operated on, except that a creation creates exactly one; a create carries a
`lid` that other operations may point at, and must be linked to the organisation through the
records of the request; a field the aggregate may not change (a relationship outside it, a field
its `writable` leaves out) may be carried but not changed; a creation has no target and carries
the KBO number of an organisation that is not registered yet (an ILV or a vervoerregioraad may go
without); a record another organisation still links to cannot be deleted; at most 100 operations
and 100 values per field. Everything else, with the status codes, is in [docs/api.md](docs/api.md).

## What is stored

Requests, steps, versions, record states, links and errors live in the change-requests graph; the
records themselves live in the application (public) graph. The vocabulary is
`http://lblod.data.gift/vocabularies/change-requests/` (`cr:`), defined in
[`vocabulary/change-requests.ttl`](vocabulary/change-requests.ttl); everything else reuses
standard terms.

```mermaid
flowchart LR
  R["cr:ChangeRequest<br/>mu:uuid, dct:created, adms:status, cr:aggregate<br/>cr:target → organisation, pav:createdBy → organisation, dct:creator → person<br/>dct:isReplacedBy → newer request"]
  A["cr:Action (a step)<br/>dct:type, adms:status (after it), schema:position, prov:startedAtTime<br/>prov:wasAssociatedWith → person or the service, cr:actingOrganisation, cr:rule, dct:description"]
  V["cr:ProposedVersion<br/>dct:isVersionOf → record, cr:masterUuid, cr:resourceType<br/>cr:operation as:Create / as:Update / as:Delete, cr:changesProperty<br/>+ the record's own predicates with the new values"]
  B["cr:RecordState<br/>dct:isVersionOf → record<br/>+ the record's own predicates with the values at that moment"]
  L["rdf:Statement<br/>rdf:subject, rdf:predicate, rdf:object → the deleted record"]
  E["oslc:Error<br/>oslc:message, dct:created, dct:creator → the service, dct:references → request"]
  A -->|dct:isPartOf| R
  A -->|prov:generated, on the indiening| V
  A -->|prov:invalidated, on an apply: what it replaced| B
  A -->|task:error, on a failed apply| E
  V -->|cr:base, what the form started from| B
  B -->|cr:incomingLink, links to a deleted record| L
```

- A version holds only the fields it changes; relationships point at record URIs, never at other
  versions; a version never carries the record's `rdf:type`.
- The old and the new value of every applied field follow from the state the apply replaced and
  the version; the conflicts an approval overrode are derived from them, not stored.
- Statuses and step types are SKOS concepts with UUID URIs, loaded by an app-lokale-verkenner migration.
- The change-requests graph is not exported (no deltas, no LDES): a version is a proposal, not the
  state of a record.

A full Turtle example and ready-to-paste SPARQL queries (one request, its diff, a record's
history, ABB's queue, everything at once) are in [docs/data-model.md](docs/data-model.md).

## Authorization

```mermaid
flowchart LR
  Browser -->|GET, JSON:API| Resources[mu-cl-resources]
  Browser -->|POST /change-requests| Service[change-request-service]
  Resources -->|read, logged in| Orgs[("organisation graph, administrative-unit<br/>organisation data")]
  Resources -->|read| Public[("public graph<br/>code lists, mock-login accounts")]
  Service -->|scope: read + write| Orgs
  Service -->|scope: read| Public
  Service -->|scope: read + write| CR[("change-requests graph<br/>requests, steps, versions, states")]
  Service -->|scope: read| Sessions[("sessions graph")]
  Service -->|scope: read| Users[("users graph<br/>persons and accounts of ACM/IDM")]
  Service -->|scope: write| Mails[("mail graph<br/>the outbox")]
```

- The template sends `DEFAULT_MU_AUTH_SCOPE` with every query, together with the user's session,
  so writes stay attributed to the user. sparql-parser grants the writes to that scope only.
- Nobody else has a write grant on the organisation data: a direct POST, PATCH or DELETE on a
  resource route is refused.
- Needs mu-identifier 1.11.0 or later, which strips `mu-auth-scope` from browser requests.
- The service finds the person of a session, and the e-mail address of the person who submitted a
  request, in the graphs its scope reads. So the login must store its persons and accounts in a
  graph the scope reads: one graph for all of them, not one per organisation, because ABB's step
  on a request needs the address of a person of another organisation.
- Who may do what is decided by the rules in `policies/`: an organisation edits itself and
  registers events about itself, a gemeente, OCMW, provincie or AVI requests the organisations it
  manages, ABB does everything and alone decides; the requester answers and contests. Who sees a
  request is a configured filter: everyone, or the involved organisations while it waits.

The sparql-parser configuration and the facts it rests on are in
[docs/authorization.md](docs/authorization.md).

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `DEFAULT_MU_AUTH_SCOPE` | `http://services.lblod.info/change-request-service` | the scope sparql-parser grants the writes to |
| `APPLICATION_GRAPH` | `MU_APPLICATION_GRAPH` or `http://mu.semte.ch/application` | the graph of the organisation data (`http://mu.semte.ch/graphs/administrative-unit` in app-lokale-verkenner, as in OP) |
| `CHANGE_REQUESTS_GRAPH` | `http://mu.semte.ch/graphs/change-requests` | the graph of the requests |
| `MODEL_DIR` | `/config/resources` | the mu-cl-resources JSON model files |
| `CONFIG_FILE` | `/config/change-requests.json` | the aggregates, what may be registered and by whom, the visibility and the ABB organisation (below) |
| `MAX_BODY_SIZE` | `5mb` in the image (the template's default is `100kb`) | body limit; a mounted development checkout must set it itself |
| `SPARQL_MAX_ROWS` | `10000` | Virtuoso's row limit; queries are batched to stay under it |
| `EMAIL_FROM` | none | the sender of the mails, an address or `Name <address>`; without it nothing is sent |
| `EMAIL_BASE_URL` | none | where the requester reaches the frontend (`https://…`, no path); without it nothing is sent |
| `EMAIL_BASE_URL_ABB` | `EMAIL_BASE_URL` | where ABB reaches the frontend, when that is another host |
| `EMAIL_TO_ABB` | none | the mailbox of ABB, one address without a name; without it ABB gets no mail |
| `EMAIL_TO_TECHNICAL` | none | who hears of a failed apply, one address; without it nobody does |
| `EMAIL_REDIRECT_TO` | none | test environments: every mail goes to this address instead and names who it was meant for |
| `EMAIL_GRAPH` | `http://mu.semte.ch/graphs/system/email` | the graph of the stack's mailbox |
| `EMAIL_FOLDER_URI` | `http://data.lblod.info/id/mail-folders/2` | its outbox folder |

```json
{
  "aggregates": {
    "organization-core-data": { "kind": "edit", "root": "organizations", "members": ["addresses", "contact-points", "sites", "structured-identifiers", "identifiers"], "references": ["locations", "concepts", "site-types"],
      "writable": { "organizations": ["name", "legal-name", "alternative-name", "purpose", "expected-end-date", "content-themes", "identifiers", "primary-site", "sites"] } },
    "site": { "kind": "edit", "root": "sites", "members": ["addresses", "contact-points", "organizations"], "references": ["site-types", "concepts"],
      "writable": { "organizations": ["sites", "primary-site"] } },
    "new-organisation": { "kind": "creation", "root": "organizations", "members": ["identifiers", "structured-identifiers", "sites", "addresses", "contact-points", "change-events", "change-event-results", "decisions"], "references": ["organization-classification-codes", "organization-status-codes", "concepts", "locations", "site-types", "change-event-types"] },
    "change-event": { "kind": "change-event", "root": "change-events", "members": ["change-event-results", "decisions", "decision-activities", "organizations"], "references": ["change-event-types", "organization-status-codes", "concepts", "locations"],
      "writable": { "organizations": ["name", "legal-name", "organization-status", "legal-form", "scope", "additional-qualifications"] } },
    "related-organizations": { "kind": "edit", "root": "organizations", "members": ["memberships", "periods-of-time"], "references": ["membership-roles"],
      "writable": { "organizations": [] } },
    "change-event-edit": { "kind": "edit", "root": "change-events", "members": ["change-event-results", "decisions", "decision-activities", "organizations"], "references": ["change-event-types", "organization-status-codes", "concepts", "locations"],
      "writable": { "organizations": ["name", "legal-name"] }, "reverse": ["decision-activities.gives-cause-to"] }
  },
  "registration": {
    "types": { "administrative-units": ["<gemeente>", "<AGB>", "<ILV>", "…"], "registered-organizations": ["<ziekenhuisvereniging>", "<zorgraad>", "…"] },
    "foundingEventType": "http://lblod.data.gift/concepts/f0e2706a-3b64-4464-ad9c-4e65dc976288",
    "kboOptional": ["<ILV>", "<vervoerregioraad>"]
  },
  "creatableClassifications": { "<classification of a gemeente>": ["<AGB>", "<projectvereniging>", "…"], "<OCMW>": ["…"] },
  "pendingVisibleTo": "everyone",
  "abbUri": "http://data.lblod.info/id/bestuurseenheden/141d9d6b-54af-4d17-b313-8d1c30bc3f5b",
  "notifications": {
    "requestPath": "/aanvragen/{{id}}",
    "kinds": ["creation", "change-event"],
    "mails": [
      { "step": "indiening", "to": "requester", "subject": "…", "text": ["Beste,", "", "… {{organisation}} …", "", "{{link}}"] },
      { "step": "intrekking", "by": "requester", "to": "abb", "subject": "…", "text": "…" },
      { "status": "afgehandeld", "to": "requester", "subject": "…", "text": "…" },
      { "status": "mislukt", "kinds": ["edit", "creation", "change-event"], "to": "technical", "subject": "… {{id}} …", "text": "…" }
    ]
  }
}
```

An aggregate is a whitelist: `root` and `members` are the types a request may create, update and
delete; `references` are code lists a record may link to but never change; `kind` (required) says
whether it is an `edit` (applied at once), a `creation` (a new organisation, whose root must be the
organisation type) or a `change-event`. `writable` narrows, per type, the fields the aggregate may
change on a record that exists; any other field may be carried, but unchanged. A record that stores
its link to the organisation (a membership's `member`, a change event's original or resulting
organisation) belongs to the target's aggregate through that link; `reverse` lists
`type.relationship` pairs between records of the aggregate whose inverse the service follows too
(the decision activity that points at its decision). `registration` lists
every classification the service registers, by the resource type it registers it as (ABB may
request all of them), the change-event type of the oprichting every creation carries, and the
classifications registered without a KBO number. `creatableClassifications` is the "Wie beheert"
table: which classification an organisation may request, by the classification it has itself.
`pendingVisibleTo` (required) is `everyone` or `involved`: who sees a request that still waits.
`notifications` (optional) lists the mails: see [E-mail notifications](#e-mail-notifications).
The operations are applied in the order they are listed, so a create comes before the record that
links it; a new record is linked from the side the backend stores the link on, since an inverse
relationship of a create is not written (a change event's `results`, a decision activity's
`gives-cause-to`). Nothing has a default that widens what a request may do: a missing `kind` or
`pendingVisibleTo` stops the service at start-up. app-lokale-verkenner keeps the same file in
`config/change-requests/change-requests.json`; the two copies must be equal. A new field only needs
the resources model and the frontend (and the `writable` list of its aggregate, where it has one); a
new type is added to its aggregate.

## E-mail notifications

When the service stores a step, it writes the mails the configuration lists for that step into the
outbox of the stack's mailbox (`nmo:Email`, with the step as `dct:references`), and
[deliver-email-service](https://github.com/redpencilio/deliver-email-service) sends them. Which
step mails whom, and what a mail says, is configuration, not code.

Each entry of `notifications.mails` is one mail:

| Field | Meaning |
| --- | --- |
| `step` | the type of the stored step: `indiening`, `informatievraag`, `informatieantwoord`, `afkeuring`, `betwisting`, `intrekking`, `afhandeling`, `hertoepassing`. Not `goedkeuring`: an approval is reported once it is applied, as its `afhandeling` |
| `status` | the outcome of the step: `afgehandeld` (applied, after an approval or a re-apply), `mislukt` (the apply failed), `ingediend`, `informatie-gevraagd`, `afgekeurd`, `ingetrokken`. A mail names a step, a status or both. |
| `by` | who took the step: `requester`, `abb` or `service`; left out when it does not matter |
| `kinds` | the kinds of request the mail is for; by default the `kinds` of the block, by default all |
| `to` | `requester` (the person who submitted the request), `abb` or `technical` |
| `subject`, `text` | the mail; `text` is a string or an array of lines. `{{link}}` is the page of the request (`requestPath` on `EMAIL_BASE_URL`), `{{organisation}}` the name of the organisation the request is about (on one line, cut at 200 characters), `{{id}}` the id of the request |

- **The requester is one person:** the one who submitted the request, also when a colleague
  answers or contests. Their address is the `foaf:email` the login stores on the person
  (acmidm-login-service with `ENABLE_EMAIL_CLAIM`), looked up when the mail is written.
- **Known limitation: one address per person.** ACM/IDM gives an address per organisation a person
  works for; the login keeps one per person, so someone who logs in for several organisations gets
  every mail at one address.
- **No address, no mail.** A person without an address, an unset `EMAIL_TO_ABB` or
  `EMAIL_TO_TECHNICAL`: that mail is left out and logged, the others are written.
- **What is applied at once mails nobody:** an edit, or what ABB requests itself. Only a failed
  apply sets off its mail, whatever the kind.
- **What ABB requests itself has no validation flow, and mails nobody.** That also holds when
  such a request waited for a review of its conflicts, or when its apply failed and ABB took it
  up again: neither the person at ABB who submitted it nor ABB's mailbox is mailed. A failed
  apply reaches the technical address.
- **A mail never fails a step.** An error while writing a mail is logged and the mail is lost; the
  request and its step stand. The mails of a step are written before its answer is sent.
- **A step that fails sets off no mail.** The mails go through the same triplestore as the step.
  The exception is a failed apply: the technical address is told also when the failure itself
  could not be recorded.
- **Nothing is sent by default.** The service sends mails only when the configuration lists them,
  `EMAIL_FROM` and `EMAIL_BASE_URL` are set, and every address is one address (`EMAIL_TO_ABB`,
  `EMAIL_TO_TECHNICAL`, `EMAIL_REDIRECT_TO`; a name or a list is refused); its start-up log says
  which.
- **Test environments** set `EMAIL_REDIRECT_TO`: every mail goes to that address, with the address
  it was meant for in front of its subject.
- **A subject is cut at 250 characters and a text at 3500.** sparql-parser stores a longer literal
  as a file, and the mail would hold the address of that file.

A typo in a field name, a step, a status, a recipient or a placeholder stops the service at
start-up, and the log names the entry and the field. A stack checks an edited file by starting
the service.

## Development

```sh
npm run setup    # once: the template's node_modules, its `mu` helper and the dev dependencies (needs docker)
npm test         # 238 unit tests against OP's model, every query they send parsed as SPARQL 1.1;
                 # MODEL_DIR=../app-lokale-verkenner/config/resources npm test for app-lokale-verkenner's
scripts/e2e-mock-login.sh   # the whole flow against a running app-lokale-verkenner (mock-login as two gemeenten and ABB)
```

How app-lokale-verkenner runs the service, the test fixtures, the datatype table and the scripts are in
[docs/development.md](docs/development.md).

## Open points

- `wijziging` (editing a pending request) is reserved and stays unused: a pending request is
  answered, contested or withdrawn, never amended.
- frontend-lokale-verkenner has the request screens (Alle aanvragen, the Aanvraagformulier with
  its tabs and the decision modals, from the Figma screens of 16 October 2026), the creation form
  and the change-event form.
- A change-event request is about one organisation: events that involve several (fusie,
  samenvoeging) are not requests yet.
- A creation needs the KBO number of a registered organisation; a lookup in the KBO is not built.
- A `mislukt` request can be rejected or withdrawn while its half-run apply may have left a
  record stripped (or a creation half written); the recorded replaced states would allow a restore
  step.
- Which fields a change event may change does not depend on its type yet: a "Wijziging
  werkingsgebied" could change the name too. ABB sees the operations before approving.
- sparql-parser 0.0.15 drops a batch of an update that keeps failing without reporting it; the
  service reads its writes back to notice, but the cause belongs upstream.
- The lock per organisation is in-process: one service instance.
- The pages send no base on a delete yet, so a delete is only checked against changes since it was
  submitted.
- A list merges into what the record holds at apply time: an item removed and re-added by someone
  else after the submission is removed again.
- The vocabulary and the two code lists are to be proposed to lblod/vocabularies and lblod/codelists.
- The errors of failed applies live in a graph without deltas, out of reach of the error alert service.
