# 기대한 사건 수와 실제 기록 대조

`contracts expectedEventCoverage`는 **여러분이 적은 기대 건수**와 파일에 든 사건 수를 비교합니다. "이 시간에 이 로트의 출하 기록이 3건 있어야 한다"를 적어 두면 몇 건이 있는지, 빠졌는지, 알 수 없는지를 답합니다.

- 기대 건수를 도구가 짐작하지 않습니다. 파일의 사건 수를 세어 기대 건수로 삼지도 않습니다.
- 어느 공장의 기록인지는 여러분이 파일마다 적습니다. `readPoint`나 로트로 짐작하지 않습니다.
- 물건이 실제로 움직였는지, 이력이 완전한지는 말하지 않습니다. 추적과 회수 범위의 계산에도 쓰이지 않습니다.

## 기대 건수 적기

공장 A에서 한 시간 동안 로트 하나의 출하 기록이 1건 있어야 한다는 예입니다.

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

위의 내용을 `coverage.json`에 저장하고, 공장에서 받은 기록을 `capture.json`이라고 하면 이렇게 실행합니다. 파일은 `documentIndex`에 적은 차례대로 줍니다. 첫 파일이 0입니다.

<!-- verify-docs: skip needs your own manifest and capture file -->
```sh
node scripts/epcis.cjs contracts expectedEventCoverage --manifest coverage.json --file capture.json
```

| 필드 | 뜻 |
|---|---|
| `sources` | 준 파일마다 이름과 공장을 적습니다. 파일을 못 받은 곳은 `documentIndex`를 `null`로 적으면 "읽지 못함"으로 셉니다. 확인하지 못한 공장 이름을 적지 마세요. 도구는 이 말을 그대로 믿습니다. |
| `lot` | 로트, 제품이나 용기의 번호입니다. 사건에 직접 적힌 번호만 셉니다. 상자 속에 든 것이나 일련번호의 로트로 짐작하지 않습니다. |
| `window` | 사건 시각의 범위입니다. `ge`는 넣고 `lt`는 뺍니다. |
| `expectedCount` | 0은 "없어야 한다", `null`은 "몇 건이어야 하는지 모른다"입니다. |
| `asOfRecordTime` | 적으면 저장 시각(`recordTime`)이 그때까지인 기록만 셉니다. 그 뒤에 저장한 기록은 `late`로 따로 셉니다. |

공장, 사건 유형, 업무 단계, 번호와 시각이 모두 맞는 사건을 셉니다. 파일은 16개, `sources`는 64개, `expected`는 256개, 기록은 모두 50,000건까지입니다. 조건이 같고 시간이 겹치는 항목 둘은 거절합니다. 한 사건이 여러 항목에 들 수는 있습니다. 예를 들어 로트 둘을 쓴 공정은 두 로트에서 한 번씩 셉니다.

**v0.18.0부터 번호와 업무 단계를 표기가 아니라 가리키는 대상으로 비교합니다.** `trace`와 같은 규칙입니다. `urn:epc:class:lgtin:…`, 어느 도메인의 GS1 Digital Link, 문서의 접두사로 줄인 번호가 같은 로트를 가리키면 같은 것으로 셉니다. `cbv:BizStep-shipping`은 `shipping`입니다. `eventID`가 없는 사건은 내용으로 알아보므로 두 파일에 든 같은 사건은 한 번만 셉니다. v0.16.0은 글자 그대로 비교해서 이런 사건을 빠졌다고 했습니다. 전에 한 점검은 다시 하세요. 화면에는 같아 보이지만 글자 구성이 다른 두 이름(유니코드 NFC와 NFD)과 대소문자, 구분 기호, 숫자 앞의 0만 다른 두 번호(`RM-77`과 `rm77`)는 다른 이름으로 두고, 이때는 `incomplete`와 `identifier_not_read`로 답합니다.

## 결과 읽기

| 종료 코드 | `verdict` | 뜻 |
|---:|---|---|
| 0 | `pass` | 적은 범위를 모두 확인했고 지적할 것이 없습니다. |
| 2 | `fail` | 빠졌거나, 너무 많거나, 같은 `eventID`의 내용이 서로 다릅니다. `incompleteReasons`도 함께 보세요. |
| 3 | `incomplete` | 지적할 것은 없지만 확인하지 못한 것이 있습니다. |
| 1 | 없음 | 기대 건수 파일이나 명령이 잘못됐습니다. |

`scopes`에 항목마다 상태가 나옵니다.

| `status` | 뜻 |
|---|---|
| `present` | 기대한 만큼 있습니다. |
| `missing` | 기대보다 적습니다. 왜 없는지는 알 수 없습니다. |
| `ambiguous` | 기대보다 많거나, 같은 `eventID`의 내용이나 공장이 서로 다릅니다. |
| `not_expected` | 0건이어야 하고 없습니다. |
| `unread` | 그 공장의 파일 가운데 받지 못했거나 읽지 못한 것이 있습니다. |
| `not_known` | 몇 건인지 정할 수 없습니다. 이유는 `incompleteReasons`에 있습니다. |

확실하게 읽지 못한 것이 있으면 빠졌다고 하지 않습니다. 너무 많다는 근거로도 쓰지 않습니다.

| `incompleteReasons` | 무슨 일인가 | 할 일 |
|---|---|---|
| `unread_source` | 그 공장의 파일 하나 이상을 받지 못했거나 읽지 못했습니다. `sources`의 `code`와 `path`에 처음 걸린 곳이 나옵니다. | 파일을 `validate`로 확인 |
| `no_declared_source_for_plant` | 그 공장의 파일을 하나도 적지 않았습니다. | `sources`에 적기 |
| `identifier_not_read` | 공장, 유형, 단계와 시각이 맞는 사건에 확실하게 읽지 못한 번호가 있습니다. 설명되지 않은 접두사, 틀린 검증 숫자, 다른 문서만 선언한 접두사, 찾는 로트와 대소문자나 구분 기호만 다른 번호입니다. 건수는 `identifiersNotRead`입니다. | `@context`에 접두사를 선언하거나 번호 고치기 |
| `lot_of_scope_not_read` | 기대 건수 파일의 `lot`이 GS1 번호처럼 보이지만 맞지 않습니다. | 번호의 자릿수와 검증 숫자 |
| `unknown_business_step` | 사건에 업무 단계가 없거나, 회사가 만든 단계를 찾는데 접두사가 설명되지 않은 단계가 적혀 있습니다. | 기록한 곳에 확인 |
| `equal_events_without_id` | `eventID`가 없고 내용이 같은 사건이 한 파일에 여럿입니다. 두 파일에 하나씩 있으면, 확장 필드의 `01`과 `1`이나 인증 정보처럼 표준의 사건 해시가 구별하지 않는 값이 서로 다르게 적혀 있을 때만 그렇습니다. 한쪽에만 적혀 있으면 한 건으로 셉니다. 또는 `eventID`가 없는 사건이 다른 사건과 시각, 업무 단계, 동작, 물건이 같고 시간대 같은 다른 필드만 다릅니다. 한 번 있었던 일을 두 번 적었는지, 두 번 있었던 일인지 알 수 없습니다. 시각은 1000분의 1초까지 비교합니다. | 사건마다 `eventID` 넣기 |
| `field_not_read` | 그 공장의 문서에 `eventList` 옆의 읽지 않는 필드가 있습니다. 건수는 `sources[].unreadFields`입니다. | 사건이 그 안에 들어 있는지 확인 |
| `unknown_record_time` | `asOfRecordTime`을 적었는데 저장 시각이 없는 사건이 있습니다. | 저장소의 수신 시각 |
| `declaration_without_original` | 잘못 적었다는 선언만 있고 원래 기록이 없습니다. | 빠진 파일 |
| `ambiguous_event_identity_or_origin` | 같은 `eventID`의 사건이 내용이나 공장이 다릅니다. 어느 쪽도 세지 않습니다. | 두 기록 비교 |
| `unknown_expected_count` | `expectedCount`가 `null`입니다. | 기대 건수 정하기 |
| `no_declared_expectations` | `expected`가 비어 있습니다. | 기대 건수 적기 |
| `unread_source_outside_scope` | `expected`에 없는 공장의 파일을 읽지 못했습니다. | 그 공장도 확인할지 정하기 |

그 밖에 알아 둘 것입니다.

- 같은 사건을 여러 번 받았으면 한 번만 세고, 몇 번 되풀이됐는지를 `replayed`에 적습니다.
- 오류 선언은 원래 기록으로 세지 않습니다. 정정까지 적용한 상태를 보려면 `fold`를 쓰세요.
- `coverage`는 기대 건수에 대한 비율이고 1을 넘지 않습니다. 확인하지 못한 것이 있거나 기대 건수가 0이나 `null`이면 `null`입니다.
- 결과에 사건의 내용은 싣지 않습니다.
- **완전성 센서스와 증분 델타 (`--completeness-census`, `--prior-report`, v0.21.0)**: `--completeness-census`를 붙이면 `completenessCensus` 블록이 추가되어 6개 상태(`present`, `missing`, `ambiguous`, `not_expected`, `unread`, `not_known`)별 비율(`statusDistribution`)과 공장별(`byPlant`)·업무 단계별(`byBizStep`) 집계 요약을 함께 보고합니다. 이전 실행 결과를 `--prior-report prev.json`으로 넘기면 `incrementalDelta`(`recordsBefore`, `recordsAfter`, `recordsAdded`, `scopesResolved`, `scopesRegressed`)를 계산합니다. 옵션을 생략하면 기존 출력과 같습니다.

기대한 것과 본 것을 따로 두는 생각은 천문학의 [선택 함수와 완전성 연구](https://arxiv.org/abs/2111.04127)와 [ANTARES 사건 중계기](https://arxiv.org/abs/2011.12385)에서 얻었습니다. 방법을 옮겨 쓴 것은 아니며 EPCIS 적합성의 근거도 아닙니다.
