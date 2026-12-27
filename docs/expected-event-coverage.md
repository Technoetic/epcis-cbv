# Expected event coverage (opt-in)

This local diagnostic compares **declared expectations** with raw original
assertions in explicitly attributed documents. It does not supply a denominator
from the events or infer a plant from readPoint, location, lot or business step.
It is not a claim of physical completeness, shipment status, event truth, or
conformance of the entire supply chain. Core trace, corrected-state folding and
SQL do not use this diagnostic.

## Manifest

A minimal synthetic example (one expected ObjectEvent for a lot during a
half-open event-time interval):

```json
{
  "schema": "epcis-coverage-manifest/v1",
  "asOfRecordTime": "2026-12-26T12:00:00Z",
  "sources": [
    { "id": "plant-a-export", "plant": "plant-a", "documentIndex": 0 }
  ],
  "expected": [
    {
      "id": "expected-shipping",
      "plant": "plant-a",
      "lot": "https://example.org/lot/one",
      "eventType": "ObjectEvent",
      "bizStep": "shipping",
      "window": { "ge": "2026-12-26T10:00:00Z", "lt": "2026-12-26T11:00:00Z" },
      "expectedCount": 1
    }
  ]
}
```

Run the CLI with the manifest and documents in the declared index order:

```sh
node scripts/epcis.cjs contracts expectedEventCoverage --manifest coverage.json --file capture.json
```

Exit 0 means the declared local scope is evaluated with no findings; 2 means findings
(include any separate incompleteReasons), 3 means incomplete only. Invalid manifest
syntax or options are input errors. JSON remains available on exit 2 and 3. Missing
or invalid file arguments preserve their original index as unread. The caller may
also declare unread sources with documentIndex null, without a file argument.

Use local EPCIS 2.0 documents only. The first document supplied to the
diagnostic is index 0; every supplied document must be attributed exactly
once. A declared source which cannot be read has documentIndex null; the
diagnostic also accepts a null document slot and reports it unread, not
empty. The source identifier and plant are operator declarations, not verified
source signatures. Never enter a plant assignment you cannot substantiate.

Expected count is a nonnegative integer (0 explicitly means not expected) or
null (denominator is unknown, not zero). An optional record-time cutoff
requires recordTime <= cutoff. Known-late records count separately; a matching
record whose recordTime is unavailable is not silently assigned an arrival
time. An event counts when the declared plant, the event type, the business step
and a directly listed EPC or quantity identifier agree; no inferred lot/serial
relations or recursive containment.

Since v0.17.0 the lot, the step and the event ID are compared by what they name,
not by their spelling, as in `trace`. `urn:epc:class:lgtin:…`, a GS1 Digital Link
on any domain and an identifier with a prefix of the document are the same lot.
`cbv:BizStep-shipping` is `shipping`. An event without `eventID` is recognized by
its content, so the same event in two files counts once. v0.16.0 compared plain
text and reported such events as missing. Run old audits again. Two names that
look the same on a screen and are put together from other signs (Unicode NFC and
NFD) stay two, and the scope is then `incomplete` with `identifier_not_read`.

The accepted JSON shape is closed, with unique identifiers/indexes, bounded
sources (64), documents (16), scopes (256), and total records (50,000). Scopes
with identical criteria and overlapping event-time windows are refused.
Different scopes may share an event (e.g., a transformation with two lots);
no aggregate coverage or denominator is inferred.

## Reading results

* present: observed count equals positive declared count without known missing
  sources or unresolved matching evidence.
* missing: fewer than required within the declared, read and resolved local
  scope. This does not say why an event is absent.
* ambiguous: known excess or conflicting event ID content/plant attribution.
* not_known: no denominator/source, unknown matching record time/business
  step, an error declaration for which no original is known in scope, or
  something that could not be read for sure (see below).
* unread: at least one declared source for this scope was unavailable or
  invalid under the local profile.
* not_expected: count explicitly set to zero, no observed candidates and no
  unresolved evidence.

What could not be read for sure makes a scope incomplete. It is never reported
as missing, and it is no evidence for too many events.

| `incompleteReasons` | What happened | What to do |
|---|---|---|
| `identifier_not_read` | An event of this plant, type, step and time has an identifier in its goods that is not known for sure: a prefix that nobody explains, a wrong check digit, or a prefix that only another document declares. `identifiersNotRead` counts such events. | Declare the prefix in `@context`, or correct the identifier. |
| `lot_of_scope_not_read` | The `lot` in the manifest looks like a GS1 identifier and is not a valid one. | Correct the manifest. |
| `unknown_business_step` | The event names no step, or one with a prefix that nobody explains while a step of your own is expected. | Ask whoever recorded it. |
| `equal_events_without_id` | Events without `eventID` say the same, or an event without `eventID` has the time, step, action and goods of another one and differs in some other field, such as the time zone offset. That is one event twice or two real events, and nobody can tell. Times are compared to the millisecond. | Give each event an `eventID`. |
| `field_not_read` | A document of this plant has a field beside `eventList` that this tool does not read. `sources[].unreadFields` counts them. | See whether events are in it. |

A source that was refused has `code` and `path` of the first problem. `validate`
explains it.

Identical assertions replayed with the same eventID are counted once, with
their visible replay count and separate declared source IDs reported. Different
assertions with conflicting identity or origin are not selected. Error
declarations are not counted as original assertions; the diagnostic is not
an effective-state or correction adjudicator. Known-time records outside the
cutoff are not counted. Event bodies or excluded event IDs are not output.

Coverage is null when the denominator is unknown/zero, or the scope is
unresolved; otherwise it is min(observed / expectedCount, 1), alongside
separate excess findings. No scope-level ratio replaces the evidence details.
A finding and incomplete status may coexist; inspect both findings and
incompleteReasons. The diagnostic verdict is fail when findings exist,
incomplete when only incomplete reasons exist, and pass otherwise.

Research inspiration: [selection functions and completeness in Gaia](https://arxiv.org/abs/2111.04127)
and [the ANTARES astronomical event broker](https://arxiv.org/abs/2011.12385).
This is an offline design analogy, not adoption of an astronomical model or
proof of EPCIS conformance.
