# 결과 읽는 법

명령은 JSON을 화면에 냅니다. 숫자를 옮겨 적기 전에 아래 네 가지를 차례로 확인하세요.

1. **종료 코드**가 0인가
2. **`reviewRequired`** 가 `false`인가
3. `true`라면 **`alerts`** 에 무슨 이유가 적혔는가
4. **`observed`** 가 `true`인가(찾던 로트나 제품이 문서에 나오기는 하는가)

> [!IMPORTANT]
> **경고와 함께 나온 0은 "없음"이 아닙니다.** `shipped: 0`에 `alerts`가 붙어 있으면 "출하되지 않았다"가 아니라 "출하됐는지 이 문서로는 알 수 없다"입니다.

**모르는 이름이 나오면 이 페이지에서 Ctrl+F로 찾으세요.** 명령마다 모아 둔 표는 다음과 같습니다.

| 명령 | 표 |
|---|---|
| `validate`, 파일을 읽는 모든 명령 | [문서를 읽을 때](#document) |
| `trace`, `statusBasis` | [출하 추적](#trace) |
| `lineageLeadTime`, `trace --lead-time` | [소요 시간](#lead-time) |
| `blastRadius`, `weightedBlastRadius`, `judgmentProfile` | [회수 범위](#recall) |
| `judgmentStaleness` | [저장한 판정 다시 확인하기](#judgment) |
| `trace --db`, `query --db` | [데이터베이스에서 읽을 때](#database) |
| SQL 키트의 q01, q02, q08과 Lite q01 | [SQL 키트의 회수 질의](#sql-kit) |
| `sensorTraceAnomaly` | [센서](#sensor) |
| `fold`, `lotCooccurrence`, `identifierRetirementChain`, `--disclosure` | [정정, 동시 출현, 옛 식별자](#other) |
| `cbv validate` | [CBV 검사 코드](#cbv-codes) |
| `convertUnit`, `auditUnit`, `dl`, `cbv lookup`, `cbv party`, `tableReport` | [변환과 연결](#convert) |
| `verifyReceipt`, `verifyArtifact`, `withdrawalImpact`, `dte` | [검증 기록과 서명](#signature) |
| `transparencyLog`, `verifyTransparency` | [투명성 로그](#log) |
| `check` | [파일 점검](#check) |
| `hash` | [해시를 확인하는 방법](epcis.md#hash) |
| 0이 아닌 종료 코드, 오류 메시지 | [종료 코드](#exit-codes), [오류](#errors) |

<a id="review"></a>
## 검토가 필요하다는 표시

| 필드 | 뜻 | 할 일 |
|---|---|---|
| `alerts` | 답이 틀렸거나 빠진 것이 있을 수 있습니다. | 사람이 확인합니다. |
| `reviewRequired` | `alerts`가 하나라도 있으면 `true`입니다. | `true`인 동안에는 결과를 결론으로 쓰지 않습니다. |
| `notices` | 정상적인 사실입니다. 예를 들어 팔레트를 전부 비운 기록이 있습니다. | 읽어 두면 됩니다. |

각 항목에는 대문자로 쓴 이유 `reason`이 있고, 관련 사건 `eventID`나 대상 `id`가 붙습니다. 같은 이유가 여러 번 나오면 `count`로 묶습니다.

로트 번호를 `R7` 대신 `R8`로 잘못 친 예입니다. 아래는 결과의 일부입니다.

```sh
node scripts/epcis.cjs trace --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R8
```

```text
"observed": false,
"reviewRequired": true,
"counts": { "produced": 0, "producedLots": 0, "shipped": 0, "shippedLots": 0,
            "received": 0, "receivedLots": 0, "nonConformant": 0 },
"alerts": [ { "reason": "ROOT_NOT_OBSERVED", "candidates": [
  { "id": "https://id.gs1.org/01/09520123456795/10/R7", "why": "same item" } ] } ]
```

출하가 0건인 것이 아니라 찾는 로트가 문서에 없습니다. `candidates`에 같은 품목의 R7이 나오므로 번호를 잘못 친 것을 알 수 있습니다.

<a id="document"></a>
### 문서를 읽을 때

`validate`는 아래 이유를 모두 냅니다. 다른 명령은 그 답에 영향을 줄 수 있는 것만 냅니다.

| `alerts`의 `reason` | 무슨 일인가 | 할 일 |
|---|---|---|
| `NO_EVENTS` | 문서에 사건이 없습니다. 명령마다 어떻게 끝나는지는 [아래](#no-events)에 있습니다. | 내보낸 프로그램의 기간과 조건 확인 |
| `UNREAD_FIELD` | 사건 목록 옆에 이 도구가 읽지 않는 필드가 있습니다. | 사건이 그 안에 들어 있는지 확인 |
| `UNREADABLE_IDENTIFIER` | GS1 번호처럼 보이지만 자릿수, 글자, 검증 숫자가 맞지 않습니다. `urn:epcglobal:`로 시작하지만 GS1이 정하지 않은 이름도 해당합니다. 적힌 글자 그대로 비교하므로 같은 물건의 다른 표기와 이어지지 않습니다. | 번호의 자릿수와 검증 숫자 |
| `LOT_IN_LIST_OF_UNITS` | 낱개를 적는 목록(`epcList` 등)에 로트나 품목 번호가 있습니다. 일련번호 없이 종류만 적은 용기, 서류, 부품 번호도 해당합니다. 수량을 알 수 없습니다. | 로트는 `quantityList`에 수량과 함께 적기. 하나뿐인 물건이면 일련번호까지 적기 |
| `UNIT_IN_LIST_OF_AMOUNTS` | 수량 목록(`quantityList` 등)에 팔레트 번호나 일련번호가 1이 아닌 수량과 함께 있습니다. 그런 번호는 물건 하나를 가리키므로 하나로 셌습니다. 수량이 1이거나 없으면 `notices`에 나옵니다. | 번호와 수량 중 틀린 것. 한 물건은 낱개 목록에 적기 |
| `CONTAINER_WITHOUT_SERIAL` | 용기(`parentID`)를 로트나 종류의 번호로 적었습니다. 같은 번호의 상자가 여럿일 수 있어 어느 상자에 담았는지 알 수 없습니다. 추적은 그 번호의 상자가 움직이면 담은 물건도 모두 함께 움직인 것으로 보므로 수량이 틀릴 수 있습니다. | 상자마다 일련번호나 SSCC 붙이기 |
| `EQUAL_EVENTS_WITHOUT_ID` | 한 문서에 `eventID` 없이 내용이 똑같은 사건이 둘 이상 있고 수량이 적혀 있습니다. 한 건으로 셌습니다. 시각은 1000분의 1초까지 비교하므로 그보다 짧은 차이는 같은 시각입니다. 서로 다른 문서에 하나씩 있으면, 표준의 사건 해시가 구별하지 않는 값이 두 기록에서 다를 때만 나옵니다. 확장 필드의 `01`과 `1`, `certificationInfo`, 설명(`rdfs:comment`), 웹 주소에서 `?` 뒤에 적은 유통기한이 그런 값입니다. 이때 `field`는 처음으로 다른 필드입니다. 인증 정보, 설명, 유통기한이 한쪽에만 있으면 전달하면서 빠진 것으로 보고 묻지 않습니다. 내용이 같고 `eventID`가 서로 다른 사건이 여럿일 때 `eventID` 없는 사건이 또 있어도 나오며, 이때는 따로 셉니다. 수량을 더하지 않는 `blastRadius`와 `lineageLeadTime`에서는 `notices`에 나옵니다. | 실제로 두 번 있었던 일이면 사건마다 `eventID`를 넣고, 같은 기록이면 하나를 빼거나 두 기록에 같은 `eventID` 넣기 |
| `POSSIBLE_COPY_OF_EVENT` | `eventID` 없는 사건이 다른 사건과 시각, 업무 단계, 물건, 수량이 모두 같고 다른 필드 하나 이상이 다릅니다. 같은 기록의 사본일 수 있지만 두 건으로 셌으므로 수량이 두 배일 수 있습니다. `otherEventID`는 비슷한 사건이고 `field`는 처음으로 다른 필드입니다. 센서 기록, 검사, 재고 확인처럼 물건을 보기만 한 사건은 어느 보고서도 수량을 더하지 않으므로 `notices`에 나옵니다. `blastRadius`와 `lineageLeadTime`에서는 언제나 `notices`입니다. | 사본이면 하나를 빼거나 두 기록에 같은 `eventID` 넣기. 다른 일이면 사건마다 `eventID` 넣기 |
| `CONTAINER_IN_ITSELF` | 용기가 자기 내용물 목록에 다른 표기로 들어 있습니다. | 용기나 내용물의 번호 |
| `UNKNOWN_CBV_ATTRIBUTE` | `cbvmda:`를 붙인 이름이 CBV에 없습니다. 거래처의 프로그램은 이 값을 찾지 못합니다. | 이름의 철자와 대소문자. 회사의 필드라면 회사의 접두사 |
| `LOCATION_ATTRIBUTE_IN_ILMD` | 장소나 당사자의 속성(`cbvmda:city` 등)이 `ilmd`에 있습니다. CBV 2.0 9.3절이 금지합니다. | 문서 머리의 기준 정보로 옮기기 |
| `NAME_WITHOUT_PREFIX` | 확장 필드 안의 이름에 접두사가 없습니다. 다른 JSON-LD 프로그램은 그 필드를 버릴 수 있습니다. | `ext:` 같은 접두사 붙이기 |
| `UNDECLARED_PREFIX` | 업무 단계, 상태나 필드 이름에 쓴 접두사가 문서에 선언되지 않았습니다. 회사가 만든 값으로 읽습니다. 필드는 읽지 않은 다른 `@context` 주소가 있을 때만 이렇게 읽고, 없으면 오류입니다. | `@context`에 접두사 선언 |
| `CONTEXT_NOT_READ` | 이 도구가 갖고 있지 않은 `@context` 주소입니다. 내려받지 않으므로 거기서 정한 이름의 뜻을 모릅니다. | 필요한 접두사를 문서에 직접 적기 |
| `IDENTIFIER_PREFIX_NOT_READ` | 물건이나 장소의 번호를 줄인 이름으로 적었는데 그 접두사의 주소를 모릅니다. 적힌 글자 그대로 비교합니다. 읽지 않은 `@context` 주소가 있을 때와, 같은 글자로 끝나는 전체 주소나 URN(`other`)이 함께 있을 때 나옵니다. 둘이 같은 물건이면 추적이 거기서 끊깁니다. 회사가 정한 `acme:drum:7` 같은 이름만 있으면 나오지 않습니다. | 접두사를 `@context`에 선언하거나 전체 주소로 적기 |
| `IDENTIFIER_PREFIX_FROM_OTHER_DOCUMENT` | 이 문서가 선언하지 않은 접두사로 적은 번호를, 함께 준 다른 문서가 선언한 주소로 읽었습니다. 두 회사가 같은 접두사를 다르게 쓴다면 엉뚱한 물건이 됩니다. 그래서 찾는 대상과 관계없어 보이는 사건에 있어도 나옵니다. | 문서마다 접두사 선언하기 |
| `IDENTIFIER_LOOKS_THE_SAME` | 화면에는 똑같이 보이는 두 이름의 글자 구성이 다릅니다. macOS의 파일 이름처럼 `가`를 `ㄱ`과 `ㅏ`로 나누어 저장한 경우입니다. 적힌 글자 그대로 비교하므로 서로 다른 이름입니다. 둘이 같은 물건이면 추적이 거기서 끊깁니다. `other`는 먼저 나온 이름입니다. | 두 이름을 같은 구성(유니코드 NFC)으로 적기 |
| `IDENTIFIER_ALMOST_THE_SAME` | 물건이나 공정의 두 번호가 대소문자, 구분 기호와 빈칸, 숫자 앞의 0에서만 다릅니다. 로트 `RM-77`과 `rm77`, `0000012345`와 `12345`가 그렇습니다. 적힌 글자 그대로 비교하므로 서로 다른 번호로 셌습니다. 둘이 같은 물건이면 한쪽에서 이어진 제품과 출하가 다른 쪽의 답에 없습니다. `id`는 그 사건에 적힌 번호, `other`는 비슷한 번호입니다. `L1-1`과 `L11`, `RM-77`과 `RM-78`은 묻지 않습니다. 묻는 것과 묻지 않는 것은 [비슷한 번호](epcis.md#almost-the-same)에 있습니다. | 같은 물건인지 확인하기. 같으면 한 가지로 고쳐 적기. 대소문자로 물건을 구별하는 회사라면 서로 다른 번호일 수 있음 |
| `UNKNOWN_SENSOR_TERM` | 센서 항목의 이름이나 값이 표준에 없습니다. | 측정 종류와 필드 이름의 철자 |
| `SENSOR_TIME_AFTER_EVENT` | 센서 시각이 사건 시각보다 늦습니다. | 두 장치의 시계와 시간대 |
| `SENSOR_FIELD_CONFLICT` | 한 센서 기록의 `sensorMetadata`와 `sensorReport`에 같은 필드가 다른 값으로 있습니다. 어느 값이 맞는지 알 수 없습니다. | 둘 중 틀린 것 지우기 |

이름을 잘못 읽었을 수 있는 세 이유(`IDENTIFIER_PREFIX_NOT_READ`, `IDENTIFIER_PREFIX_FROM_OTHER_DOCUMENT`, `IDENTIFIER_LOOKS_THE_SAME`)가 주문 번호(`bizTransactionList`)나 보낸 곳과 받는 곳(`sourceList`, `destinationList`)에 있으면 물건을 따라가는 명령은 경고하지 않습니다. 그 값으로 물건을 찾지 않기 때문입니다. 주문에 물건을 붙이거나 떼는 기록(`TransactionEvent`)의 주문 번호는 경고합니다. `validate`와 공급사를 세는 `lotCooccurrence`는 모두 경고합니다.

`validate`는 함께 있어야 하는 센서 값의 짝을 검사하지 않습니다. 표준편차(`sDev`)는 평균(`meanValue`)과, 백분위 순위(`percRank`)는 백분위 값(`percValue`)과 함께 있어야 합니다. 이 검사는 [`cbv validate`](cbv.md)가 `MeanRequired`와 `PercentilePair`로 합니다.

| `notices`의 `reason` | 무슨 일인가 |
|---|---|
| `DERIVED_EVENT_ID` | `eventID`가 없어 사건의 내용으로 만든 번호를 붙였습니다. |
| `EVENT_ID_FROM_SAME_CONTENT` | `eventID` 없는 사건의 내용이 번호가 있는 사건과 같아 한 건으로 셌습니다. 시각은 1000분의 1초까지 비교합니다. |
| `DUPLICATE_EVENT` | 같은 사건이 여러 번 들어 있어 한 건으로 셌습니다. `eventID`가 없는 사건은 시각을 1000분의 1초까지 비교하므로, 1000분의 1초보다 짧은 간격의 두 기록도 한 건입니다. 수량이 있는 두 기록의 인증 정보나 설명이 서로 다르면 이 알림 대신 `EQUAL_EVENTS_WITHOUT_ID`로 묻습니다. |
| `EVENT_IN_TWO_SPELLINGS` | 같은 `eventID`의 사건이 시차, 용어, 번호의 표기만 다르게 두 번 있어 한 건으로 셌습니다. `field`는 표기가 다른 첫 필드입니다. `eventID`의 표기만 다를 때도 나옵니다. |
| `DECLARATION_BEFORE_EVENT_TIME` | 오류 선언의 시각이 사건 시각보다 이릅니다. 사건 시각을 잘못 적어 정정한 것이면 정상입니다. 선언은 그대로 적용합니다. |
| `REPEATED_MEMBER` | 한 목록에 같은 물건이 두 번 있어 한 번만 셌습니다. URN과 Digital Link처럼 표기가 달라도 같은 물건입니다. |
| `IDENTIFIER_PREFIX_EXPANDED` | `ext:dock1`처럼 문서가 선언한 접두사로 적은 번호를 전체 주소로 읽었습니다. |
| `IDENTIFIER_NOT_ENCODED` | 번호에 주소에 쓸 수 없는 글자(한글, 중괄호 등)가 있습니다. 거래처의 프로그램이 거절하거나 바꿀 수 있으므로 `%EA%B0%80`처럼 퍼센트 표기로 적으세요. |
| `GS1_NAME_NOT_COMPARED` | `gs1:` 이름은 이 도구에 목록이 없어 맞는 이름인지 대조하지 않았습니다. |
| `SENSOR_FIELD_REPEATED` | 같은 센서 필드가 `sensorMetadata`와 `sensorReport`에 같은 값으로 있습니다. 표준은 한 곳에만 적게 합니다. |
| `OWN_SENSOR_TERM` | 회사가 만든 측정 종류입니다. 단위가 맞는지는 확인하지 않습니다. |
| `MASTER_DATA_NOT_READ` | 문서에 든 기준 정보(`epcisMasterData`)는 읽지 않습니다. |
| `NAMESPACE_WITHOUT_ENDING` | 접두사의 주소가 `/`나 `#`로 끝나지 않습니다. 이름이 주소 끝에 바로 붙습니다. |
| `PREFIX_NOT_A_SCHEME_NAME` | `x_p`처럼 밑줄이 든 접두사입니다. 이 도구는 읽지만 GS1의 JSON 스키마는 거부합니다. |

<a id="no-events"></a>
**사건이 없는 문서**는 표준에 맞는 문서라 오류가 아닙니다. 그러나 내보내는 조건이 틀렸을 때도 똑같이 생겼습니다. 그래서 이런 문서를 받은 명령은 0으로 끝날 때도 표준 오류에 `NO_EVENTS`나, 찾는 것이 없다는 다른 이유(`ROOT_NOT_OBSERVED`, `NO_READINGS` 등)를 적습니다.

| 명령 | 사건이 없는 문서만 주었을 때 | 종료 코드 |
|---|---|---:|
| `validate`, `cbv validate`, `validationReceipt`, `auditUnit`, `hash` | 확인한 것이 없습니다. | 3 |
| `capture` | 저장한 사건이 없습니다. | 0 |
| `dte prove --original` | 가린 파일과 비교한 것이 없습니다. | 3 |
| `dte wrap` | 봉투를 만들지 않습니다. 사건이 없는 봉투는 `dte verify`가 거절합니다. | 1 |
| `dte mask`, `cbv normalize`, `signArtifact`, `transparencyLog` | 결과를 만들고 사건이 없다고 알립니다. | 0 |

**사건이 든 파일과 빈 파일을 함께 주면** 답은 사건이 든 파일에 관한 것이고 종료 코드도 그대로입니다. 내보내기 하나가 비어 있었다는 것을 놓치기 쉬우므로, 빈 파일의 이름을 표준 오류에 `NO_EVENTS (파일 이름)`으로 적습니다. 표준 출력의 `reviewRequired`는 바뀌지 않으므로, 여러 파일을 자동으로 처리하면 표준 오류도 읽으세요. `transparencyLog`는 이름 대신 항목 번호를 결과의 `alerts`에 적습니다.

`signArtifact`와 `transparencyLog`는 파일의 내용을 검사하지 않습니다. 그래서 사건 목록이 아예 없는 EPCIS 문서, 사건이 없는 봉투, 사건이 없는 가린 파일도 `NO_EVENTS`로 알립니다.

<a id="trace"></a>
### 출하 추적(`trace`, `statusBasis`)

| `reason` | 무슨 일인가 | 확인할 것 |
|---|---|---|
| `ROOT_NOT_OBSERVED` | 찾는 번호가 문서에 없습니다. 비슷한 번호가 있으면 세 개까지 함께 보여 줍니다. | 번호의 철자, 빠진 파일 |
| `NO_KNOWN_CONTENTS` | 스캔한 팔레트나 상자에 무엇이 들었는지 기록이 없고, 그때 행방을 모르는 대상 물건이 있었습니다. 대상 물건이 들어 있을 수 없었다면 `notices`에 나옵니다. 도착한 뒤 나간 기록이 없는 물건은 그 장소에 있는 것으로 보므로, 다른 장소에서 나간 팔레트는 묻지 않습니다. 상자 단위 품목(GTIN 첫 자리 1~8)은 속에 든 품목이나 로트 번호가 대상과 같을 때만 묻고 `candidates`에 적습니다. 대상 상자의 속 품목이 낱개로 나가거나 쓰여도 묻고, 그 낱개를 `other`에 적습니다. [회사 번호로 적은 용기](#own-containers)도 묻습니다. | 포장 기록, 상자를 뜯은 기록 |
| `CONTENTS_NOT_FOLLOWED` | 팔레트나 상자의 번호로 찾았는데, 그 안의 물건이 꺼내졌거나 따로 움직였습니다. 결과는 그 용기의 움직임만 셉니다. 모두 든 채로 있으면 `notices`에 나옵니다. | 속 물건 하나하나를 `trace`로 다시 찾기. 무엇이 들어 있었는지는 `blastRadius`가 보여 줍니다. |
| `UNKNOWN_INPUT_CONTENTS` | 용기째 공정에 넣었는데 용기의 내용물을 모릅니다. 대상 물건이 들어 있을 수 없었다면 `notices`에 나옵니다. [회사 번호로 적은 용기](#own-containers)도 묻습니다. | 포장 기록, 투입 로트 |
| `ORDER_AT_SAME_TIME_UNKNOWN` | 용기를 비우거나 쓴 시각이 채우거나 내보낸 시각과 똑같아 어느 것이 먼저인지 알 수 없습니다. | 실제 순서, 기록한 시계의 단위 |
| `OLD_LOAD_MAY_REMAIN` | 나갔던 용기를 비운 기록 없이 다시 채워 보내거나 썼습니다. 전에 담은 물건(`ids`)도 들어 있는 것으로 셉니다. | 해체 기록 누락 |
| `LEFT_BEFORE_USE` | 이미 나간 제품이 돌아온 기록 없이 용기에 든 채 공정에 들어간 것으로 적혀 있습니다. | 용기에서 꺼낸 기록, 반품 기록 |
| `PREPARED_NOT_SHIPPED` | 상차나 출하 대기 기록은 있는데 출하 기록이 없습니다. | 출하 도크의 기록 |
| `UNKNOWN_BUSINESS_STEP` | 표준에 없는 업무 단계를 거친 뒤 행방을 모르는 대상 제품이 있습니다. 그 단계가 출하를 뜻할 수도 있습니다. 모두 나갔거나 쓰였으면, 또는 생산·포장 기록이면 `notices`에 나옵니다. 이미 나간 제품이 도착한 곳에서 거친 단계도 `notices`입니다. | 그 값을 만든 시스템의 담당자 |
| `OBSERVED_WITHOUT_STEP` | 업무 단계 없이 스캔했고 나간 기록이 없습니다. | 그 스캔이 출하인지 |
| `POSSIBLE_SHIPMENT` | 운송 중이라는 표시는 있는데 출하 기록이 없습니다. | 출하 도크의 기록 |
| `PACKED_AFTER_LEAVING` | 상자가 나간 뒤에 포장 기록이 적혔습니다. | 스캐너의 시계, 포장 순서 |
| `OBSERVED_NOT_PACKED` | 상자 안에서 봤지만 넣은 기록이 없습니다. | 포장 기록 |
| `LOT_SHIPMENT_MAY_INCLUDE_SERIAL` | 대상 제품의 로트가 수량으로만 출하됐습니다. 대상 일련번호의 로트를 모르는데, 같은 품목이면서 생산 기록이 없는 로트가 출하된 때도 나옵니다. | 출하 명세의 일련번호, 일련번호의 로트 |
| `LOT_RECEIPT_MAY_INCLUDE_SERIAL`, `LOT_INPUT_MAY_INCLUDE_SERIAL` | 위와 같은 로트가 수량으로만 도착했거나 공정에 투입됐습니다. | 입고 명세, 투입한 일련번호 |
| `CLASS_SHIPMENT_WITHOUT_LOT` | 로트 번호 없이 품목으로만 출하했습니다. | 출하 명세의 로트 번호 |
| `CLASS_WITHOUT_LOT` | 대상 제품은 품목으로만 적혀 있는데 같은 품목의 로트나 일련번호(`other`)가 나갔거나 도착했거나 쓰였습니다. 같은 물건인지 알 수 없습니다. | 빠진 로트 번호 |
| `LOT_MAY_BE_COUNTED_TWICE` | 같은 로트의 같은 수량이 두 단계, 두 종류의 기록(도크 스캔과 출하 명세), 또는 나간 용기의 내용물과 따로 적은 수량에 있습니다. 한 번 나간 것을 두 번 적었을 수 있습니다. 번호를 없앤 기록(`decommissioning`)과 폐기한 기록(`destroying`)에 같은 수량이 있을 때도 나옵니다. 포장 기록 하나에 상자와 그 상자에 든 양 이상의 같은 로트 수량을 함께 적은 팔레트가 나가거나 쓰이거나 팔렸을 때도 나옵니다. 상자에 든 것과 따로 적은 수량을 더한 수량이 그 팔레트의 다른 기록에 있으면 그 수량으로 세고 묻지 않습니다. [약정](epcis.md#mixed-packing)을 확인한 뒤 해석을 지정할 수 있습니다. 이 알림이 나오면 `lots`의 `notLeft`는 `null`입니다. 없앤 것과 폐기한 것을 더하면 만든 수량이나 그 회사로 보낸 수량보다 많아질 때는 같은 물건으로 보고 한 번만 빼며, 묻지 않습니다. | 출하 명세의 건수, 없앤 것과 폐기한 것이 같은 물건인지, 상자 밖에 따로 실은 것이 있는지 |
| `PACKING_AMOUNT_CONFLICT` | 약정상 합계가 확인한 상자 안의 양보다 적습니다. | 거래처 약정, 단위와 수량 |
| `PACKING_AMOUNT_UNKNOWN` | 포장 시점의 하위 수량 또는 연결을 확정할 수 없습니다. | 상자별 투입량과 시각 |
| `HANDOVER_UNCONFIRMED` | 출하량과 인수량 대조가 끝나지 않았습니다. | `handover[].reason`, 거래 문서와 인수 근거 |
| `UNPACKING_ORDER_CHANGES_QUANTITY` | 허용한 시각 차이 안에서 포장 해제와 출하의 순서에 따라 수량이 달라집니다. | `clockSensitivity.examples`의 두 기록과 장비 시계 |
| `UNPACKING_COMPARISON_LIMIT` | 비교 한도 50,000쌍을 넘겨 일부만 확인했습니다. | 필요한 선행 이력을 포함해 대상 기간과 자료 범위를 조정 |
| `LOT_LEFT_MORE_THAN_MADE` | 만든 수량보다 많이 나갔거나, 나간 것과 쓴 것과 폐기한 것을 더하면 만든 수량보다 많습니다. 돌아온 것은 다시 나가거나 폐기될 수 있고, 나간 것을 다른 곳에서 쓰거나 폐기한 것은 두 번 세지 않습니다. `eventID`는 수량이 처음 모자란 기록입니다. 폐기했거나 번호를 없앤 수량은 `ended`에 있습니다. | 생산 수량, 중복된 출하, 빠진 반품 기록 |
| `GONE_BEFORE_SCAN` | 이미 쓰였거나 폐기된 물건이 문서에서는 스캔한 용기 안에 남아 있습니다. 폐기했거나 번호를 없앤 물건을 그 뒤에 다시 스캔, 포장, 투입한 기록이 있을 때도 나옵니다. 수량으로 적은 로트는 폐기하고 남은 수량보다 많이 적힌 기록이 있을 때 나옵니다. 이때 `ended`는 폐기했거나 번호를 없앤 기록의 `eventID`입니다. | 용기에서 꺼낸 기록, 폐기 기록이 맞는지, 같은 번호를 붙인 다른 물건 |
| `USED_LOT_MAY_REMAIN` | 용기에 담은 로트를 쓴 기록이 있는데, 그 용기에서 꺼낸 것인지 남은 양이 얼마인지 모릅니다. 만든 수량이 쓴 것과 남은 것을 모두 채우면 `notices`에 나옵니다. | 용기에서 꺼낸 기록, 입고 수량 |
| `UNKNOWN_RECORD_TIME` | 저장 시각을 모르는 기록이 기준 시각 조회에 걸렸습니다. | 저장소의 수신 시각 |
| `PACKING_PARENT_CONFLICT` | 한 제품이 동시에 두 곳에 포장돼 있습니다. `--single-parent`를 주면 경고이고, 주지 않으면 `notices`에 나옵니다. | 해체 기록 누락 |
| `REVIEW_VOID_SHIPPING` | 출하 취소가 어느 출하를 취소하는지 확실하지 않습니다. 취소한 물건이 다른 단계, 용기, 출하 명세에 나간 것으로 남아 있을 때, 같은 출하를 한 번 더 취소한 것인지 그 뒤에 나간 물건의 일부를 취소한 것인지 모를 때도 나옵니다. | 취소 기록의 대상 목록 |
| `LOT_AMOUNT_UNCERTAIN` | 한 기록에 용기와 로트 수량을 함께 적었는데 용기에 담은 수량과 다릅니다. 나갔거나 판 기록이면 둘을 더해 셉니다. 공정 기록이면 `lots`의 `notLeft`가 `null`입니다. 공정 기록에서는 용기에 든 로트 가운데 일부만 수량을 적었을 때, 한 공정의 두 기록에 용기와 그만큼의 수량이 나뉘어 있을 때, 투입한 제품 안에 든 부품과 같은 수량을 따로 적었을 때도 나옵니다. 쓰거나 수리한 용기에 얼마가 들어 있었는지 알 수 없을 때도 나옵니다. 수리나 검사를 거쳐 나온 용기에 다른 것을 더 담았거나 나온 수량이 든 수량과 다른데 그 용기를 쓰거나 보냈을 때, 이미 쓴 용기에서 새로 담은 것보다 많이 꺼냈거나 그 용기를 팔았을 때입니다. 로트가 든 용기를 번호만 적어 폐기했는데 안에 든 것도 버렸는지에 따라 남은 수량이 달라질 때와, 생산 기록의 산출물에 로트와 함께 적기만 하고 포장 기록이 없는 용기(SSCC, GRAI)를 쓰거나 보내거나 팔거나 폐기했을 때도 나옵니다. | 용기 밖에 따로 있던 수량인지, 용기에 남은 것이 있는지, 수리하거나 폐기한 물건이 용기에 담겨 있었는지. 공정 기록에 용기와 수량을 함께 적어서 나온 물음이고 늘 같은 뜻으로 적는다면 [`--input-amount`](epcis.md#input-amount)로 알려 주세요. 출하·판매·폐기 기록과 수리한 용기에 대한 물음은 옵션을 줘도 남습니다. |
| `CLASS_MEMBERSHIP_NOT_SERIALIZED` | 나가거나 도착한 용기에 로트가 들어 있는데 수량을 적지 않았습니다. | 포장 기록의 수량 |
| `SERIAL_WITHOUT_LOT` | 대상 로트와 같은 품목인데 로트를 알 수 없는 일련번호가 나갔거나 도착했거나 쓰였습니다. 대상 로트의 제품일 수 있습니다. `n/a`나 `-`처럼 모른다는 뜻의 값도 로트를 모르는 것으로 봅니다. 로트를 적은 것 같지만 읽지 못한 필드가 있으면 `lotField`에 사건과 이름이 나옵니다. | `lotField`의 필드 이름, 일련번호의 로트 |
| `CONTENTS_USED_TWICE` | 용기를 채운 기록 없이 다시 써서, 일련번호 하나가 두 번 투입된 것으로 나옵니다. | 두 번째 투입 전의 포장 기록 |
| `CLASS_ROOT_NOT_EXPANDED` | 품목 번호(GTIN)만으로 찾았습니다. 문서에 따로 있는 그 품목의 로트와 일련번호(`examples`)는 결과에 넣지 않았습니다. | 로트 번호나 일련번호로 다시 찾기 |
| `PROCESS_WITHOUT_OUTPUT` | 대상 물건이 들어간 공정에 산출 기록이 없습니다. 무엇이 됐는지 문서로는 알 수 없습니다. 기준 시각에 아직 진행 중이던 공정이면 `notices`에 나옵니다. | 그 공정의 산출 기록 |
| `PROCESS_WITHOUT_INPUT` | 공정에 산출 기록만 있고 투입 기록이 없습니다. 대상 물건이 들어갔을 수 있습니다. 그럴 수 없었다면 `notices`에 나옵니다. | 그 공정의 투입 기록 |
| `ARRIVED_WITHOUT_LEAVING` | 대상 물건이 다른 장소에 도착했는데 나간 기록이 없습니다. `shipped`에 세지 않았으므로 실제로는 나간 것입니다. 전에 있던 장소를 모르거나 같은 장소이면 `notices`에 나옵니다. | 빠진 출하 기록 |
| `ELSEWHERE_WITHOUT_LEAVING` | 대상 물건이 나간 기록 없이 다른 회사의 장소에 있습니다. 거기서 보관, 검사, 포장했거나 공정에 쓴 기록이 있습니다. 나간 것으로 세지 않았지만 실제로는 나갔을 수 있습니다. 로트의 일부가 나갔으면, 나간 수량을 모두 더한 것보다 많은 양이 그 장소의 한 기록에 있을 때만 나옵니다. `examples`에 물건, 장소, 그 기록(`eventID`)이 나옵니다. GLN의 앞 여섯 자리나 인터넷 주소의 도메인이 다르면 다른 회사로 봅니다. 한 회사가 그런 번호나 도메인을 여러 개 쓰면 자기 장소도 나옵니다. | 그 장소가 어느 회사인지, 빠진 출하 기록 |
| `ENDED_NOT_DESTROYED` | 번호를 없앤 기록(`decommissioning`)만 있고 물건을 폐기한 기록이 없는데, 같은 품목의 새 번호가 그 뒤에 나타났습니다(`candidates`). 라벨을 바꿔 붙인 물건일 수 있습니다. 새 번호가 없으면 `notices`에 나옵니다. | 새 라벨을 붙인 기록 |
| `OUTPUT_AFTER_SCAN` | 제품이 만들어지기 전의 시각으로 스캔 기록이 있어 그 스캔을 세지 않았습니다. | 생산과 스캔의 시각 |
| `LATE_TRANSFORMATION_INPUT` | 제품이 나가거나 도착한 뒤의 시각으로 원료 투입 기록이 있습니다. 공정을 늦게 적은 것으로 보고, 이미 나간 것도 대상 제품으로 셉니다. 그 사이에 나가거나 도착한 스캔이 없으면 `notices`에 나옵니다. | 투입 시각, 제품이 돌아온 기록 |
| `UNMATCHED_DELETE`, `UNMATCHED_DELETE_ALL` | 넣은 기록이 없는 물건을 용기에서 꺼냈거나, 무엇이 들었는지 모르는 용기를 비웠습니다. 앞서 나간 용기에 그 물건이 들어 있었을 수 있습니다. 꺼낸 용기를 잘못 적었다면, 그 물건은 기록과 달리 다른 용기에 없습니다. | 빠진 포장 기록, 꺼낸 용기의 번호 |
| `UNSUPPORTED_SHIPMENT_OBSERVATION` | 출하나 도착 단계가 생산 기록이나 주문에서 뺀 기록에 적혀 있어 세지 않았습니다. | 실제로 나가거나 도착했는지 |
| `UNRESOLVED_EPC_SCHEME` | 읽지 못한 번호가 대상의 다른 표기일 수 있습니다. 결과에 영향을 주지 않으면 `notices`에 나옵니다. | 번호의 자릿수와 표기 |
| `MISSING_ORIGINALS` | 잘못 적었다는 선언만 있고 원래 기록이 문서에 없습니다. | 빠진 파일 |
| `PACKING_CYCLE` | 두 용기가 서로를 담고 있는 것으로 적혀 있습니다. | 포장 기록 |

로트를 수량으로 관리한다면 `counts.shipped`(일련번호가 있는 제품 수)만 보지 말고 `counts.shippedLots`와 `lots`의 수량을 함께 보세요.

경고는 아니지만 **회수할 때 꼭 읽어야 하는** `notices`도 있습니다.

| `reason` | 무슨 일인가 |
|---|---|
| `LEFT_BY_OTHER_STEP` | 출하가 아닌 방법으로 나갔습니다. 매장에서 팔았거나(`retail_selling`), 소비자에게 내어 줬거나(`dispensing`), 매장 출입구를 지났거나(`entering_exiting`), 수거해 갔습니다(`collecting`). **이것도 이미 나간 물건입니다.** 매장으로 보낸 뒤 그곳에서 팔았으면 `shipped`에도 들어 있으므로 두 번 세지 마세요. 그런 항목은 `alsoShipped`가 `true`이고, 그 수가 옆의 `alsoShipped`에 있습니다. 수량으로 적은 로트는 `lots`의 `notLeft`를 보세요. 보낸 것과 판 것을 모두 뺀 수량이며, 매장으로 보낸 것 중에서 판 것은 한 번만 뺍니다. |
| `NOT_SEEN_LEAVING` | 만들었지만 나간 기록이 없습니다. `notLeft`와 같은 대상입니다. 로트의 일부만 나갔으면 그 로트도 들어가며, 남은 수량은 `lots`의 `notLeft`에 있습니다. `lastSeen`은 그 물건을 마지막으로 본 장소와 개수입니다. 수량으로 적은 로트는 여러 곳에 나뉘어 있을 수 있어 장소마다 하나로 셉니다. 많은 순서로 다섯 곳까지 나오고, 더 있으면 나머지 장소의 수가 `morePlaces`에 나옵니다. 장소를 모르는 물건은 세지 않습니다. |
| `CAME_BACK` | 나갔던 물건이 돌아왔고 다시 나간 기록이 없습니다. `shipped`에는 그대로 셉니다. **지금은 돌아온 곳에 있으므로 고객에게 찾기 전에 창고부터 보세요.** 일련번호가 있는 물건만 나옵니다. 수량으로 적은 로트가 돌아왔는지는 `lots`의 `received`를 보세요. |
| `EARLIER_THAN_REWORK` | 대상 원료가 수리나 재작업에서 들어간 제품입니다. 그 전에 나갔거나 쓰인 것(`eventID`)은 그때 대상 원료가 없었으므로 세지 않았습니다. 재작업 시각이 틀렸다면 이 기록도 대상입니다. |
| `NOT_SEEN_USED` | 찾은 원료 로트가 문서에 나오지만, 쓴 기록도 나간 기록도 없습니다. 아직 재고이거나 투입 기록이 빠졌습니다. |
| `ROOT_ITSELF_MOVED` | 찾은 대상 자신이 출하되거나 도착했고, `countedIn`에 적힌 숫자에 들어 있습니다. 예를 들어 원료 로트를 찾았을 때 그 원료를 납품받은 기록이 있으면, 완제품이 하나도 안 나갔어도 `shippedLots`는 1입니다. `lots`에서는 `isRoot: true`로 표시합니다. |

`notices`의 `LOT_COUNTED_AT_EACH_SCAN`은 `lots`의 수량이 스캔할 때마다 더해졌다는 뜻입니다. 물류센터에서 받아 다시 포장해 보낸 100개는 나간 수량이 200개로 나옵니다. `arrivals`가 `true`이면 도착한 수량이 그렇습니다.

`LOT_NAMED_WITH_ITS_CONTAINER`는 용기와, 그 안에 든 것과 같은 로트 수량을 한 기록에 함께 적어서 한 번만 셌다는 뜻입니다. 그 수량이 용기 밖에서 함께 나가거나 쓰인 낱개였다면 남은 수량이 실제보다 많습니다. 공정 기록에 늘 그렇게 적는다면 [`--input-amount extra`](epcis.md#input-amount)를 주고, 아니면 용기와 낱개를 [다른 기록에 적으세요](epcis.md#lot-rest).

나머지는 계산을 어떻게 했는지 알려 주는 것이라 그냥 지나가도 됩니다.

| `reason` | 무슨 일인가 |
|---|---|
| `DELETE_ALL`, `EMPTY_CONTAINER_SCANNED` | 용기를 전부 비웠거나, 비어 있는 용기를 스캔했습니다. |
| `OBSERVATION_ONLY` | 용기 안의 물건을 보기만 한 기록(`OBSERVE`)이라 포장으로 세지 않았습니다. |
| `MOVEMENT_ON_OTHER_EVENT` | 출하나 도착이 보통의 스캔(`ObjectEvent`, `OBSERVE`)이 아닌 기록에 적혀 있습니다. 출하나 도착으로 셌습니다. |
| `LOT_AMOUNT_NOT_STATED` | 출하나 도착 기록에 로트는 있는데 수량이 없습니다. |
| `LOT_UNITS_DIFFER` | 로트를 만든 단위와 내보낸 단위가 다릅니다. 만든 수량과 나간 수량을 비교하지 않았습니다. |
| `LOT_PLACE_NOT_STATED` | 로트를 보낸 뒤에 쓰거나 팔거나 폐기한 기록에 장소가 없어서, 만든 곳에서 일어난 일로 읽었습니다. `counted`가 그렇게 센 남은 수량(`notLeft`)입니다. 보낸 곳에서 일어난 일이면 `upTo`만큼 남아 있을 수 있습니다. 그 기록에 `readPoint`나 `bizLocation`을 적으면 정해집니다. |

`statusBasis`에는 두 가지가 더 있습니다.

- `ONLY_RETRACTED_EVIDENCE`(`alerts`): 그 물건을 적은 기록이 모두 "잘못 적었다"고 취소됐습니다. 물건이 정말 없는지 확인하세요. 이미 확인했다면 `--no-retracted`로 뺍니다.
- `STATE_WITHOUT_DIRECT_SCAN`(`notices`): 출하나 도착을 물건이 아니라 담은 용기의 기록에서 알아냈습니다.

<a id="no-warning"></a>
**경고 없이 지나가는 경우도 있습니다.** 적힌 것만으로는 알 수 없는 경우입니다. 회수처럼 하나도 빠뜨리면 안 되는 일이라면 아래를 따로 확인하세요.

**수량으로만 적은 로트**는 상차 8개와 출하 8개를 같은 물건으로 봅니다. 상차를 5개와 3개로 나눠 적었어도 합이 같으면 그렇습니다. 상차한 8개가 기록 없이 나가고 다른 8개가 나중에 출하됐어도 문서에는 똑같이 적히므로 구별할 수 없습니다.

<a id="own-containers"></a>
**회사 번호로 적은 용기**는 번호를 보고 알아봅니다. `https://example.com/pallet/55`처럼 주소의 서버 이름 뒤에 용기나 차량을 뜻하는 낱말(`pallet`, `plt`, `box`, `crate`, `truck`, `팔레트`, `상자`, `대차` 등)이 있거나, 앞부분이 같은 다른 번호를 포장 기록이 용기로 쓰면 용기로 봅니다. 자산 번호(GIAI)도 같은 방법으로 봅니다. 대상 제품의 번호도 그렇게 시작하면 제품으로 봅니다. 대상이 아닌 제품은 가려내지 못하므로, 관계없는 제품 `cart/99`를 묻는 일도 있습니다. `europallet`처럼 다른 낱말과 붙여 쓴 영어 낱말은 알아보지 못합니다. 어느 쪽도 아닌 번호(`https://example.com/p/55`)의 팔레트는 제품과 구별할 수 없습니다. 이런 팔레트가 전에 다른 단계에서 스캔됐고 포장 기록 없이 나가면 경고가 나오지 않습니다. 팔레트 번호에 `pallet` 같은 낱말을 넣거나 SSCC를 쓰세요.

트럭이나 다른 용기에 실려 나간 팔레트도 내용물 기록이 없으면 묻습니다. 그 안에 팔레트와 제품을 나란히 담았다고 적었으면, 제품을 얹은 팔레트로 보고 묻지 않습니다. SSCC 하나에 내용물을 적은 상자들과 팔레트를 함께 담은 때도 그렇습니다. 팔레트에 온도 기록계 등을 붙인 기록(`AssociationEvent`)은 내용물 기록으로 치지 않습니다.

**같은 회사일 수 있는 장소**에 있는 물건은 나간 기록이 없어도 경고하지 않습니다. GLN의 앞 여섯 자리나 도메인이 같을 때, 한쪽은 GLN이고 다른 쪽은 인터넷 주소일 때, 전에 있던 장소가 적혀 있지 않을 때가 그렇습니다. 그런 장소는 `NOT_SEEN_LEAVING`의 `lastSeen`에만 나옵니다. 다음 경우에도 경고 없이 `lastSeen`에만 나옵니다.

- 한 기록의 `readPoint`와 `bizLocation` 가운데 하나가 자기 회사의 장소입니다. `lastSeen`에는 `bizLocation`이 나옵니다.
- 일련번호로 적은 제품이 다른 회사의 장소에 있고, 그 제품의 로트는 수량으로 나갔습니다. 로트에서 나간 수량보다 많은 제품이 거기 있어도 같습니다.
- 찾은 제품 자신이 다른 회사의 공정에 쓰였고, 거기 있던 다른 기록이 없습니다. `lastSeen`에는 그 공정에서 만든 제품의 장소가 나옵니다.

`lastSeen`에 적힌 곳이 모두 자기 회사의 장소인지 확인하세요. `morePlaces`가 있으면 적지 못한 장소가 더 있습니다. 다른 회사의 장소가 있다면 그 물건은 이미 나간 것일 수 있습니다.

**글자나 숫자를 잘못 적은 번호**(`RM-77`을 `RM-78`로)는 다른 물건입니다. 데이터베이스 키트의 SQL 질의(`q01`, `q02`)는 대소문자나 구분 기호만 다른 번호도 묻지 않습니다.

오류 선언이 가리키는 새 기록이 파일에 없으면 `trace`는 답을 내지 않고 1로 끝납니다. `correctiveEventIDs — include the missing corrective events before a recall`이 나오면 빠진 파일을 `--file`로 함께 주세요.

<a id="lead-time"></a>
### 소요 시간(`lineageLeadTime`, `trace --lead-time`)

`complete`가 `false`이면 시간을 계산하지 못한 것이고 `leadTimeMinutes`는 `null`입니다. 이유는 `missing`과 `alerts`에 있습니다. 종료 코드는 0이며 `--fail-on-review`를 붙이면 2입니다. 시간을 계산했어도 빠진 공정이 있을 수 있으면 [출하 추적](#trace)의 이유가 `alerts`에 나옵니다.

| `reason` | 무슨 일인가 | 할 일 |
|---|---|---|
| `ROOT_NOT_OBSERVED` | 찾는 번호가 문서에 없습니다. | 번호의 철자, 빠진 파일 |
| `NO_TRANSFORMATION_PATH` | 찾는 물건이 들어간 공정 기록이 없습니다. | 빠진 공정의 파일 |
| `PROCESS_WITHOUT_OUTPUT` | 투입 기록은 있는데 산출 기록이 없습니다. | 그 공정의 산출 기록 |
| `UNKNOWN_RECORD_TIME`, `NOT_YET_RECORDED` | `--as-of-record-time`을 썼는데 기록의 저장 시각을 모르거나, 그 시각에는 아직 저장되지 않았습니다. | 저장소의 수신 시각, 기준 시각 |
| `DECLARATION_AFTER_AS_OF` | 오류 선언이 기준 시각보다 늦습니다. | 기준 시각 |
| `UNRESOLVED_CORRECTION`, `ORIGINAL_NOT_IN_INPUT` | 정정한 새 기록이나 원래 기록이 파일에 없습니다. | 빠진 파일 |
| `CORRECTIVE_NOT_VISIBLE_AT_AS_OF`, `ORIGINAL_NOT_VISIBLE_AT_AS_OF` | 파일에는 있지만 기준 시각에는 아직 볼 수 없던 기록입니다. | 기준 시각 |
| `CORRECTIVE_HAS_NO_ORIGINAL` | 정정한 새 기록을 다시 취소한 선언만 있고, 그 새 기록이 파일에 없습니다. | 빠진 파일 |

<a id="recall"></a>
### 회수 범위(`blastRadius`, `weightedBlastRadius`, `judgmentProfile`)

| `reason` | 무슨 일인가 | 확인할 것 |
|---|---|---|
| `ROOT_NOT_OBSERVED` | 찾는 번호가 문서에 없습니다. 비슷한 번호를 세 개까지 보여 줍니다. | 번호의 철자, 빠진 파일 |
| `NO_KNOWN_CONTENTS` | 대상이거나 영향받은 용기에 무엇이 들었는지 기록이 없습니다. 영향받은 품목이 들었을 상자를 수량으로만 적은 것도 해당하며, 그 품목은 `candidates`에 나옵니다. 영향받은 상자의 속 품목이 낱개로 쓰이거나 나갔으면 그 낱개를 `other`에 적습니다. 찾는 대상이 [회사 번호로 적은 용기](#own-containers)일 때도 나옵니다. | 포장 기록, 상자를 뜯은 기록 |
| `PROCESS_WITHOUT_OUTPUT` | 영향받은 물건이 들어간 공정에 산출 기록이 없습니다. 거기서 만든 것이 목록에 빠져 있습니다. | 그 공정의 산출 기록 |
| `PROCESS_WITHOUT_INPUT` | 공정에 투입 기록이 없어 무엇으로 만들었는지 모릅니다. 영향받은 물건이 들어갔을 수 있습니다. | 그 공정의 투입 기록 |
| `UNKNOWN_INPUT_CONTENTS` | 용기째 공정에 넣었는데 내용물을 모릅니다. 영향받은 물건이 함께 들어갔을 수 있습니다. [회사 번호로 적은 용기](#own-containers)도 묻습니다. | 포장 기록, 투입 로트 |
| `CONTENTS_USED_TWICE` | 채운 기록 없이 용기를 다시 써서, 일련번호 하나가 두 번 투입된 것으로 나옵니다. | 두 번째 투입 전의 포장 기록 |
| `ORDER_AT_SAME_TIME_UNKNOWN` | 용기를 비우거나 쓴 시각과 채운 시각이 똑같아 어느 것이 먼저인지 알 수 없습니다. | 실제 순서, 기록한 시계의 단위 |
| `PACKING_NOT_RECORDED` | 용기에서 꺼냈거나 본 기록은 있는데 넣은 기록이 없습니다. | 빠진 포장 기록 |
| `LOT_MAY_INCLUDE_SERIAL` | 영향받은 일련번호의 로트를 수량으로만 쓰거나 포장했습니다. 일련번호의 로트를 모르면 같은 품목이면서 생산 기록이 없는 로트도 나옵니다. | 그 수량에 든 일련번호, 일련번호의 로트 |
| `SERIAL_WITHOUT_LOT` | 영향받은 로트(`lot`)와 같은 품목인데 로트를 알 수 없는 일련번호(`id`)가 있습니다. 그 로트의 제품이면 이 일련번호와 거기서 만든 것이 목록에 빠져 있습니다. 무엇으로 만들었는지 기록이 있는 일련번호는 묻지 않습니다. | `lotField`의 필드 이름, 일련번호의 로트 |
| `CLASS_WITHOUT_LOT` | 같은 품목이 어디서는 로트 번호가 있고 어디서는 없습니다. 다른 원료로 만든 기록이 있는 로트와 일련번호는 빼고 봅니다. | 빠진 로트 번호 |
| `UNREADABLE_IDENTIFIER` | 대상과 이어진 번호가 GS1 번호처럼 보이지만 읽을 수 없습니다. | 자릿수, 검증 숫자 |
| `TRUNCATED` | `--budget`에서 잘렸습니다. 몇 개가 빠졌는지와 필요한 값이 함께 나옵니다. | 안내에 나온 값으로 다시 실행 |

회수 범위의 `notices`에는 `detail`에 설명이 함께 나옵니다. `--exclude`로 뺀 번호가 하나도 없으면 `EXCLUDE_MATCHED_NOTHING`, 대상이 문서에 있지만 다른 것과 이어지지 않으면 `NOTHING_LINKED`입니다. `LATE_TRANSFORMATION_INPUT`은 늦게 적은 것으로 본 공정이고, 그 제품으로 전에 만든 것까지 목록에 넣었습니다. `EARLIER_THAN_REWORK`은 반대로 재작업 전에 쓰인 것이라 목록에서 뺐습니다. 나머지는 다음과 같습니다.

| `notices`의 `reason` | 무슨 일인가 |
|---|---|
| `DEPTH_LIMITED` | `--max-depth`나 판정 기준의 `graphDepth`에서 멈췄고, 그 뒤로도 이어지는 것이 있습니다. 전체 범위가 필요하면 제한을 빼세요. |
| `CO_PACKED_CONTENTS_UNKNOWN` | 영향받은 물건과 같은 큰 용기에 실렸을 뿐인 용기인데, 그 안에 무엇이 들었는지 기록이 없습니다. |
| `MISSING_ORIGINALS` | 잘못 적었다는 선언만 있고 원래 기록이 문서에 없습니다. |
| `UNCAPTURED_INPUTS` | 투입한 원료가 문서의 다른 곳에 나오지 않습니다. 그 원료가 차지하는 비율은 알 수 없습니다. |
| `SENSOR_THRESHOLD_NOT_EVALUATED` | `judgmentProfile`은 센서 기준값을 판정하지 않습니다. `sensorTraceAnomaly`에 `--min`과 `--max`를 주어 따로 확인하세요. |

<a id="judgment"></a>
### 저장한 판정 다시 확인하기(`judgmentStaleness`)

`status`가 `current`이면 0, `stale`(바탕이 바뀜)이나 `differs`(내용이 다름)이면 2로 끝납니다. 이유는 `reasons`에 있습니다.

| `reasons` | 무슨 일인가 | 할 일 |
|---|---|---|
| `seal-mismatch` | 저장한 파일이 만들어진 뒤에 바뀌었습니다. | 원본을 다시 받기 |
| `contents-differ` | 같은 입력으로 다시 계산한 결과가 저장한 판정과 다릅니다. 누가 고쳤거나 다른 버전이 만든 것입니다. | 저장한 숫자를 쓰지 말고 다시 판정 |
| `inputs-changed` | 사건 파일이 판정할 때와 다릅니다. | 새 파일로 다시 판정 |
| `profile-changed` | 판정 기준 파일이 바뀌었습니다. | 새 기준으로 다시 판정 |
| `ruleset-changed`, `lineage-calculation-changed` | 도구의 규칙이나 계산 방법이 바뀌었습니다. 버전을 올린 뒤에 흔히 나옵니다. | 지금 버전으로 다시 판정 |
| `signature-missing`, `signature-invalid`, `signature-out-of-date`, `signer-mismatch` | 서명이 없거나, 맞지 않거나, 유효 기간을 벗어났거나, 서명한 사람이 다릅니다. | [서명 확인](signing.md#verify) |

| `reason` | 무슨 일인가 |
|---|---|
| `JUDGMENT_CONTENTS_DIFFER` | 저장한 내용과 다시 계산한 내용이 다릅니다. |
| `JUDGMENT_NOT_RECALCULATED` | 사건 파일이나 기준 파일을 주지 않았거나 그 파일이 달라서 다시 계산하지 않았습니다. 이유는 `why`에 있습니다. 확인된 서명이 있으면 `notices`에 나옵니다. |
| `JUDGMENT_HAS_ALERTS` | 저장한 판정에 검토할 이유가 남아 있습니다. |
| `PROFILE_NAME_TAKEN` | 판정 기준의 이름은 기본 기준과 같은데 내용이 다릅니다. 숫자를 쓰기 전에 `decisions`를 읽으세요. |
| `JUDGMENT_DEPTH_LIMITED`, `JUDGMENT_LEFT_THINGS_OUT` | 단계 수를 제한했거나 `--exclude`로 뺀 것이 있는 판정입니다. `notices`에 나옵니다. |

<a id="database"></a>
### 데이터베이스에서 읽을 때(`trace --db`, `query --db`)

| `reason` | 무슨 일인가 | 할 일 |
|---|---|---|
| `WINDOW_LIMITED` | 기간을 정했으므로 그 밖의 사건은 읽지 않았습니다. | 기간을 넓히거나 `--around` 사용 |
| `OTHER_EVENTS_NOT_CHECKED` | `--around`로 읽은 것 말고 다른 사건이 너무 많아 살펴보지 못했습니다. 건수는 `count`에 있습니다. 대상 물건이 용기째 나간 기록이 거기 있을 수 없으면 `notices`에 나옵니다. | 기간을 나눠 확인([읽는 범위](epcis.md#database-window)) |
| `STORED_EVENT_REFUSED` | 저장된 사건 가운데 이 버전이 읽지 못한 것이 있습니다. `examples`에 사건 ID와 이유가 있습니다. 답과 이어지거나 이어지는지 알 수 없는 사건이면 경고이고, 답과 관계가 없으면 `notices`에 나옵니다. | 그 사건의 원본에서 대상 물건이 움직였는지 확인 |
| `IDENTIFIER_PREFIX_FROM_OTHER_DOCUMENT` | 저장된 사건의 번호에 그 사건의 문서가 선언하지 않은 접두사가 있어서, 이 공장의 다른 문서가 선언한 주소로 읽었습니다. 두 회사가 같은 접두사를 다른 뜻으로 썼다면 다른 물건일 수 있습니다. | 그 사건을 보낸 곳에 접두사의 주소 확인 |

그 밖의 `reason`은 파일에서 읽을 때와 같습니다. 다만 `query --db`는 받은 답에 든 사건끼리만 비교합니다. 그래서 로트 `RM-77`의 사건만 조회하면 `rm77`이 따로 있다는 `IDENTIFIER_ALMOST_THE_SAME`이 나오지 않습니다. `trace --db`는 공장의 다른 사건과도 비교합니다. 또 `examples`에 문서 번호가 없습니다. 어느 사건인지는 `eventID`로 찾습니다. `trace`의 `path`는 그 사건 안의 필드이고, `query`의 `path`에 있는 번호는 받은 답에서 그 사건의 순서입니다.

데이터베이스를 읽지 못하면 한 줄로 이유를 내고 1로 끝납니다.

| 메시지 | 무슨 일인가 | 할 일 |
|---|---|---|
| `postgres — database unavailable` | 접속하지 못했습니다. | 주소, 포트, 접속 정보 |
| `statement rejected (42501)` | 이 역할에 권한이 없습니다. | 조회는 `qa_recall_ro`, 저장은 `mes_app_rw` 역할 |
| `statement stopped after its time limit (57014)` | 10초 안에 끝나지 않았습니다. | 기간이나 `--around`로 범위 줄이기 |
| `expected the Full v0.3 schema and a visible plant on PostgreSQL 17` | 키트가 설치되지 않았거나, 그 공장이 없거나, 이 역할이 볼 수 없습니다. | 설치와 공장 번호 |
| `TooLarge` | 사건이 10,000건을 넘습니다. | 안내에 나온 옵션으로 기간 나누기 |

데이터베이스가 문서를 거절하면 `statement rejected` 뒤에 이유, 사건의 위치(`eventList[0]`이 첫 사건), 할 일이 나옵니다. `proceed`에서는 `errors[].reason`에, HTTP에서는 `errors[].detail`에 있습니다. 자주 만나는 경우입니다.

| 거절한 까닭 | 할 일 |
|---|---|
| 같은 `eventID`가 다른 내용으로 이미 저장돼 있습니다. | 저장할 때와 똑같이 보내거나, 새 사건이면 새 `eventID`를 줍니다. 저장된 사건을 고치려면 오류 선언을 씁니다. |
| 오류 선언이 가리키는 원래 사건이나 대체 사건이 없습니다. | 그 사건을 먼저 저장하거나 같은 문서에 넣습니다. |
| 이미 다른 선언으로 취소한 사건입니다. | 대체 사건도 틀렸다면 대체 사건을 취소합니다. |
| 접두사가 이 공장에 다른 주소로 저장돼 있습니다. | 이 문서에서는 다른 접두사를 씁니다. |
| 데이터베이스의 함수가 이 버전보다 오래됐습니다(`Unavailable`). | [이전 스크립트](upgrade-0.2.md#schema-018)를 실행하고 다시 저장합니다. |

문서의 `epcisBody`에 `eventList` 말고 다른 필드가 있으면 `capture`와 `serve`는 아무것도 저장하지 않고 `Unsupported`로 거절합니다. 데이터베이스에는 `eventList`의 사건만 남으므로, 받아 두면 나중에 `trace --db`가 빠진 사건을 알릴 수 없기 때문입니다. 안내에 나온 필드가 사건 목록이면 사건을 `eventList`로 옮기고, 아니면 그 필드를 지운 뒤 다시 저장하세요.

<a id="sql-kit"></a>
### SQL 키트의 회수 질의

결과의 `level`이 `ALERT`이면 답이 완전하지 않을 수 있습니다. `NOTICE`는 참고 사항입니다. Full 키트의 이유별 뜻과 할 일은 [q02가 보지 못한 것](upgrade-0.2.md#recall-gaps)에 있습니다.

SQL 질의는 출하, 폐기, 다음 공정에 쓴 기록을 보고, 물건이 있는 장소는 비교하지 않습니다. 출하 기록 없이 다른 회사의 장소에 보관한 기록(`storing`)만 있는 물건은 q02가 공장에 있는 것으로 세고, Lite q01에는 출하 칸이 빈 행으로 나옵니다. 두 질의 모두 이유를 알리지 않습니다. EPCIS 문서가 있으면 `epcis trace`로도 조회하세요. 그런 물건을 `ELSEWHERE_WITHOUT_LEAVING`으로 알립니다.

| Full 키트의 질의 | `reason` |
|---|---|
| q02의 다섯 번째 결과. q08의 두 번째 결과에는 그 가운데 `ALERT`만 | `SHIPPED_WITHOUT_SHIPMENT_LINE`, `SHIPPED_WITH_ITS_LOT`, `MAY_HAVE_LEFT_WITH_ITS_LOT`, `MAY_HAVE_LEFT_BEFORE`, `SERIAL_WITHOUT_LOT`, `AMOUNT_NOT_A_NUMBER`, `LOT_USE_NOT_RECORDED`, `LOT_USE_NOT_COMPARED`, `SCRAPPED_LOT`, `CROSS_PLANT_LINK`, `SHIPMENT_WITHOUT_LINE`, `EPCIS_DEPARTURES_NOT_READ` |
| q01의 마지막 결과 | `CROSS_PLANT_LINK` |

| Lite q01의 두 번째 결과 | 무슨 일인가 | 할 일 |
|---|---|---|
| `SOURCE_LOT_NOT_FOUND` | 이 사업장에 그 로트가 없어 아무것도 찾지 않았습니다. | 사업장, 품목, 로트 번호 확인 |
| `SHIPMENT_WITHOUT_CUSTOMER` | 출하 기록에 고객이 비어 있습니다. | 출하 기록에서 고객 찾기 |
| `LOT_SHIPMENT_WITHOUT_AMOUNT` | 로트를 출하한 기록에 수량이나 단위가 없습니다. | 출하 기록에서 수량 찾기 |
| `SHIPMENT_WITHOUT_OBJECT` | 시리얼도 로트도 적지 않은 `SHIP` 이벤트가 있습니다. 찾는 물품이 실렸을 수 있습니다. | 무엇이 나갔는지 확인 |
| `SERIAL_WITHOUT_LOT` | 찾은 로트와 품목이 같은 시리얼인데 무엇으로 만들었는지 기록이 없습니다. 이 회수에 들어갈 수 있습니다. 그대로 또는 다른 제품에 들어가 출하됐으면 출하 번호와 고객도 나옵니다. 이 고객은 첫 번째 결과에 없을 수 있습니다. | 생산 기록에서 로트를 찾아 계보를 채우고 다시 조회 |
| `SHIPPED_UNDER_ANOTHER_PART_NO` | 참고 사항입니다. `finished_part_no`와 다른 품목으로 나간 물품이라 목록에서 뺐습니다. | |
| `LOOSE_INTERMEDIATE` | 참고 사항입니다. 이 물품을 쓴 기록이 모두 무효가 되어 공장에 남아 있습니다. | |
| `SCRAPPED` | 참고 사항입니다. 폐기한 물품입니다. 로트이면 폐기한 양도 나옵니다. | |

<a id="sensor"></a>
### 센서(`sensorTraceAnomaly`)

`--min`이나 `--max`를 주면 `limitCheck.verdict`에 답이 있습니다.

| `verdict` | 뜻 | 종료 코드 |
|---|---|---:|
| `within` | 그 측정의 보고를 모두 비교했고, 모두 한계 안이며, 센서도 경보나 오류를 알리지 않았습니다. 그 측정일지도 모르는 보고도 없습니다. | 0 |
| `exceeded` | 한계를 벗어난 값이 있습니다. | 2 |
| `incomplete` | 비교하지 못한 값이 있거나 센서가 경보나 오류를 알렸습니다. | 3 |
| `not-checked` | 비교할 값이 하나도 없습니다. | 3 |

`limitCheck.appliedTo`에는 어느 측정과 단위를 한계와 비교했는지 나옵니다(예: `Temperature CEL`). 단위는 바꿔 계산하지 않으므로 먼저 보세요. 한계가 어느 단위의 값인지는 `--uom CEL`처럼 적으세요. 적으면 다른 단위의 값을 한계와 비교하지 않고 `NOT_COMPARED`로 알립니다. 적지 않으면 기록에 적힌 단위의 숫자와 그대로 비교합니다. `limitCheck.notCompared`는 비교하지 못한 건수입니다. `limitCheck.longestPause`는 비교한 값 사이의 가장 긴 공백입니다. 길면 그동안의 값은 아무도 모릅니다.

한계를 주지 않으면 이상 후보만 찾고 0으로 끝납니다. 후보는 `anomalies`에 있습니다.

| `anomalies`의 `reason` | 무슨 일인가 |
|---|---|
| `LIMIT_EXCEEDED` | 값이 `--min`과 `--max` 밖입니다. 가장 멀리 벗어난 값은 `extreme`에 있습니다. |
| `KNN_DISTANCE` | 같은 측정의 다른 값들과 많이 떨어져 있습니다. |
| `FOCUS_CHANGEPOINT` | 값의 평균이 바뀐 것으로 보입니다. |
| `PDRS_SEGMENT` | `--method pdrs-linear`에서, 기록 전체의 중앙값과 많이 다른 구간입니다. 절반 넘게 높았던 기록이면 정상이던 구간이 `down`으로 나옵니다. |
| `TIME_GAP` | 측정 간격이 평소보다 깁니다. |
| `UNIT_GAP` | 한 장치가 같은 측정을 여러 단위로 보고했습니다. 값을 이어서 비교하지 않았습니다. |

`--periodic-defrost`로 주기를 뺀 뒤에 찾은 것에는 `corrected: true`가 붙습니다. 기록된 값은 `recorded`에 있습니다.

| `alerts`의 `reason` | 무슨 일인가 | 할 일 |
|---|---|---|
| `ANOMALIES_FOUND` | 이상 후보가 있습니다. | `anomalies`의 값과 시각 |
| `NO_READINGS` | 판정할 측정값이 없습니다. | 파일과 측정 종류 |
| `INSUFFICIENT_SAMPLES` | 측정값이 적어 판정하지 않았습니다. 정상이라는 뜻이 아닙니다. 한계와 비교한 측정이거나 한계를 준 측정과 성분이 아니면 `notices`에 나옵니다. | 값을 더 모으거나 `--min`, `--max` 사용 |
| `REFERENCE_NOT_APPLIED` | `--min`, `--max`, `--target`, `--baseline-from`으로 준 기준을 쓰지 못했습니다. 측정 종류, 성분, 단위가 맞는 값이 없거나, 다른 단위의 값이나 이름을 알 수 없는 측정이 섞여 있거나, 기준 파일의 값이 12개보다 적습니다. | [기준 정하기](sensor-benchmark.md#sensor-reference) |
| `LIMIT_UNIT_NOT_STATED` | `--uom` 없이 한계(`--min`, `--max`)나 정상 수준(`--target`)을 주었는데 기록의 온도가 섭씨(`CEL`)가 아닙니다. 화씨(`FAH`) 같은 기록의 숫자와 그대로 비교했습니다. 판정과 종료 코드는 그 비교의 결과입니다. 직접 만든 측정 종류도 단위가 화씨나 켈빈(`KEL`)이면 온도로 봅니다. 비교한 값의 수는 `count`에, 단위는 `examples`에 있습니다. | 준 숫자가 어느 단위의 값인지 확인하고 `--uom`을 붙여 다시 실행 |
| `UNORDERED_SAMPLES` | 한 측정에 시각이 똑같은 값이 둘 있어 이상 후보를 찾지 않았습니다. | 장치의 시계, 중복된 값 |
| `LATE_SAMPLES` | 늦게 저장된 값 때문에 앞서 낸 경보가 달라졌습니다. 달라지지 않았으면 `notices`에 나옵니다. | 앞서 낸 경보와 이번 결과의 차이 |
| `MIXED_UNITS` | 한 장치가 같은 측정을 여러 단위로 보고해 이상 후보를 찾지 않았습니다. | 센서의 단위 설정 |
| `SENSOR_SOURCE_UNKNOWN` | 기기 번호(`deviceID`)가 없는 값은 여러 기기의 것일 수 있어 이상 후보를 찾을 때 쓰지 않습니다. 이 값들 사이의 공백도 찾지 않습니다. 한계와 비교했거나 한계를 준 측정이 아니면 `notices`에 나옵니다. 아래 두 줄도 같습니다. | 기기 번호를 적거나 `--min`, `--max` 사용 |
| `SENSOR_AGGREGATE_NOT_POINT` | 평균, 최솟값, 최댓값, 백분위만 있는 보고라 이상 후보를 찾을 때 쓰지 않습니다. | `--min`, `--max` 사용 |
| `SENSOR_POINT_TIME_UNRESOLVED` | 잰 기간만 있고 잰 시각이 없는 값이라 이상 후보를 찾을 때 쓰지 않습니다. | 잰 시각을 적거나 `--min`, `--max` 사용 |
| `POSSIBLE_RECOVERY` | 처음 값이 비정상이었고 그 뒤에 정상으로 돌아온 것일 수 있습니다. | 처음 값들을 제품의 한계와 비교 |
| `NOT_COMPARED` | 한계와 비교하지 못한 보고가 있습니다. `count`가 건수이고 `examples`의 `why`에 이유가 있습니다. 측정 종류의 이름이 표준에 없고 보낸 쪽이 따로 정한 이름이라는 근거도 없으면 [그 측정일 수 있으므로](sensor-benchmark.md#sensor-reference) 여기에 셉니다. | 숫자가 없는 보고, 단위, 최솟값이나 최댓값이 빠진 요약, 기간 밖의 사건, 측정 종류의 철자 |
| `UNRESOLVED_CORRECTIONS` | 취소된 측정값을 대신할 새 기록이 파일에 없습니다. 한계를 주었으면 판정은 `within`이 되지 않습니다. | 빠진 파일 |
| `SENSOR_REPORTED_ALARM`, `SENSOR_REPORTED_ERROR` | 센서가 스스로 경보나 오류를 알렸습니다. 오류로 표시한 값은 쓰지 않습니다. | 센서와 그 시각의 물건 |
| `SENSOR_REPORTED_OTHER` | 센서가 표준에 없는 낱말로 상태를 알렸습니다. 경보인지 이 도구는 모릅니다. | 센서 제조사의 설명 |
| `REFERENCE_SENSOR_ALARM` | `--baseline-from`으로 준 기록에서 센서가 경보나 오류를 알렸습니다. | 정상일 때의 기록이 맞는지 |
| `SINGLE_DEVICE_DRIFT` | 함께 있던 두 기기의 값이 한계 이상 벌어졌습니다(`--cross-sensor-drift`). 기기, 차이, 시간은 `examples`에 있습니다. | 두 기기를 모두 확인. 어느 쪽이 맞는지는 이 값으로 알 수 없습니다. |
| `DEVICES_NOT_COMPARED` | 같은 물건이나 장소에서 같은 측정을 함께 잰 다른 기기가 없어 견주지 못했습니다. 물건과 함께 온 기기가 도착할 때 한꺼번에 적은 값은 그 장소에서 잰 것으로 보지 않습니다. 다른 측정은 견줬으면 `notices`에 나옵니다. | 기기 번호, 단위, 장소, 시각 |
| `COMPARED_IN_PART` | 기기의 값 가운데 일부만 견줬습니다. 절반 넘게 견줬으면 `notices`에 나옵니다. | 견주지 못한 시간의 다른 기록 |
| `DRIFT_THRESHOLD_NOT_STATED` | 온도가 아닌 측정이라 얼마나 벌어져야 문제인지 알 수 없어 판단하지 않았습니다. 다른 측정은 판단했으면 `notices`에 나옵니다. | `--drift-threshold`를 기록의 단위로 |
| `PAIRS_NOT_COMPARED` | 기기의 짝이 20,000개를 넘어 나머지는 견주지 않았습니다. | `--root`나 기간으로 기기를 줄이기 |

| `notices`의 `reason` | 무슨 일인가 |
|---|---|
| `NOT_A_NUMBER` | 숫자가 아닌 보고(글자, 참·거짓 등)라 쓰지 않았습니다. |
| `OTHER_MEASUREMENT` | `--min`, `--max`를 준 측정이 아니라 한계와 비교하지 않았습니다. |
| `COMPARED_WITH_ITSELF` | 기준을 주지 않아 같은 파일의 값끼리 비교했습니다. 처음부터 계속 벗어난 값은 찾지 못합니다. |
| `BASELINE_FROM_FIRST_SAMPLES` | 처음 값들을 정상으로 보고 비교했습니다. 처음부터 벗어나 있던 것은 찾지 못합니다. |
| `TIME_GAPS_NOT_JUDGED` | 값이 네 개보다 적어 측정 간격을 판정하지 않았습니다. |
| `EXTREMES_NOT_STATED` | 평균이나 백분위만 있는 요약입니다. 적힌 값은 한계 안이지만 하나하나의 값은 벗어났을 수 있습니다. |
| `UNIT_NOT_STATED` | 측정값에 단위가 없어 한계나 목표값을 숫자 그대로 비교했습니다. |
| `VALUE_NOT_READ` | 숫자 옆에 글자, 참·거짓, 바이트나 주소가 함께 적혀 있습니다. 숫자만 썼습니다. |
| `READINGS_WITHDRAWN` | 오류 선언으로 취소된 사건의 측정값은 쓰지 않았습니다. |
| `READINGS_OUTSIDE_WINDOW` | 정한 기간 안에 쟀지만 사건 시각이 기간 밖이라 쓰지 않은 측정값이 있습니다. 한계를 주었으면 이것 대신 `NOT_COMPARED`에 셉니다. |
| `READINGS_OF_A_PLACE` | `--root`를 주었으므로, 물건을 적지 않은 장소의 측정값은 답에 넣지 않았습니다. 냉장고나 창고의 기록이면 `--root` 없이 다시 확인하세요. |
| `PAUSES_TAKEN_AS_USUAL` | 전체로 보면 긴 공백이지만 그 앞의 간격도 길어서 `focus-online`이 이상으로 보지 않았습니다. |
| `APART_BETWEEN_READINGS` | 한 기기의 값이 다른 기기의 두 측정 사이에서만 한계 이상 벌어졌습니다. 덜 자주 재는 기기가 잠깐 열린 문을 놓친 것일 수 있어 차이로 세지 않았습니다. 되풀이되면 두 기기의 측정 간격을 맞추세요. |
| `PERIODIC_CYCLE_REMOVED` | 되풀이되는 주기를 빼고 이상을 찾았습니다. 주기, 진폭, 횟수와 그 안에서 기록된 최고값(`highest`)과 최저값이 `examples`에 있습니다. `highest`가 제상으로 볼 만한 온도인지 확인하세요. |
| `PERIODIC_CYCLE_NOT_JUDGED` | 값이 모자라거나 재는 간격이 맞지 않아 주기가 있는지 판단하지 못했습니다. 아무것도 빼지 않았으므로 제상이 이상으로 나왔을 수 있습니다. |

주기를 어떻게 보았는지는 `series[].periodicDefrost.reason`에 있습니다. `PERIODIC_CYCLE_DETECTED`는 주기를 찾아 뺀 것입니다. `NON_REPEATING_EXCURSION`, `BELOW_BALUEV_SIGNIFICANCE`, `LOW_AMPLITUDE_RIPPLE`, `BELOW_L1_REDUCTION`, `CONSTANT_SERIES`는 찾아보았지만 주기로 볼 만한 것이 없던 것입니다. `INSUFFICIENT_POINTS_FOR_PERIODICITY`, `INSUFFICIENT_SPAN`, `EMPTY_FREQUENCY_BAND`, `SAMPLING_WINDOW_ALIAS`는 이 기록으로는 주기를 알 수 없는 것이며 `PERIODIC_CYCLE_NOT_JUDGED`로 알립니다.

<a id="other"></a>
### 정정, 동시 출현, 옛 식별자

**`fold`**는 정정한 기록을 반영합니다. 짝이 없는 정정이 있으면 2로 끝납니다.

| `reason` | 무슨 일인가 | 할 일 |
|---|---|---|
| `UNRESOLVED_CORRECTIONS` | 오류 선언이 가리키는 새 기록이 없습니다. 종료 코드 2 | 빠진 파일 |
| `MISSING_ORIGINALS` | 잘못 적었다는 선언만 있고 원래 기록이 없습니다. 종료 코드 2 | 빠진 파일 |
| `UNKNOWN_RECORD_TIME` | 저장 시각을 몰라 뺀 기록이 있습니다. 종료 코드 0 | 저장소의 수신 시각 |

기록마다의 이유는 `ignored`, `unresolvedDetails`, `absentOriginalDetails`에 있습니다. `AFTER_EVENT_TIME`은 사건 시각이 기준 시각보다 늦은 것, `ABSENT`는 새 기록이 파일에 없는 것입니다. 나머지 이름은 [소요 시간](#lead-time) 표에 있습니다.

**`lotCooccurrence`**는 답이 아니라 후보를 내므로 `reviewRequired`가 언제나 `true`입니다. `anomalies`의 이유는 셋입니다.

- `RARE_COMBINATION`: 함께 나온 일이 드문 조합입니다.
- `MIXED_SUPPLIER`: 한 공정이나 기록에 같은 역할의 거래처가 둘 이상입니다.
- `UNMAPPED_RESOURCE`: 읽을 수 없는 번호입니다.

`--null-control`을 쓰면 짝마다 `pairReadiness`와 그 이유(`readinessReason`)가 `nullControl`에 나옵니다([쓰는 법](epcis.md#null-control)). 끝의 세 줄은 `nullControl.alerts`입니다.

| 이름 | 무슨 일인가 |
|---|---|
| `SINGLE_CONTEXT_ONLY`, `SINGLE_RUN_ONLY`, `SINGLE_SOURCE_DOCUMENT_ONLY` | 한 사건에서만, 같은 물건이나 주문에 관한 한 번의 작업에서만, 또는 여러 문서 가운데 한 문서에서만 함께 나왔습니다. 이 짝으로 결론을 내지 마세요. |
| `BELOW_MIN_INDEPENDENT_RUNS` | 두 번 이상이지만 `--min-independent-runs`보다 적습니다. |
| `MULTI_CONTEXT_CORROBORATED` | 그 수 이상의 작업에서 함께 나왔습니다. 우연인지는 `disproportionalitySignal`을 보세요. |
| `NULL_CONTROL_NOT_POSSIBLE` | 우연과 견줄 만큼 여러 작업에 나온 짝이 없습니다. 신호가 0건이어도 관계가 없다는 뜻이 아닙니다. 기록을 더 주세요. |
| `NULL_CONTROL_WITHOUT_OTHER_RUNS` | `--root`를 주어 그 물건과 이어진 사건만 견줬습니다. 그 물건 자체는 신호가 될 수 없습니다. 다른 작업과 견주려면 `--root` 없이 다시 실행하세요. |
| `SIGNAL_IN_ONE_DOCUMENT_ONLY` | 우연으로 보기 어려울 만큼 자주 함께 나왔지만, 그 기록이 여러 파일 가운데 하나에만 있어 신호로 세지 않은 짝이 있습니다. 한 기록을 여러 파일로 나눠 냈다면 `examples`의 짝도 신호로 보세요. |

`--adjust`를 썼을 때 `guard`의 `RANK_DROP`, `SCORE_DROP`은 조정하면 순위나 점수가 정한 폭보다 크게 떨어져 원래 점수를 그대로 두었다는 뜻입니다.

**`identifierRetirementChain`**은 옛 식별자마다 `status`를 냅니다. `mapped`는 새 이름을 찾은 것, `ambiguous`는 후보가 여럿인 것, `unmapped`와 `fail-closed`는 바꾸지 않은 것입니다.

| `reason` | 무슨 일인가 |
|---|---|
| `REMOVED_IN_CBV_2_0` | CBV 2.0에서 없어진 용어입니다. |
| `UNKNOWN_TERM`, `WRONG_VOCABULARY`, `UNKNOWN_GROUP`, `INVALID_TERM_INPUT` | 표준에 없는 용어, 다른 종류의 용어, 모르는 어휘 이름, 읽을 수 없는 입력입니다. |
| `UNRECOGNISED_IDENTIFIER`, `INVALID_IDENTIFIER` | 아는 형식의 번호가 아니거나 번호가 틀렸습니다. |
| `EVENT_NOT_FOUND`, `NO_CORRECTION_HISTORY`, `NO_CORRECTIVE_EVENT` | 그 사건이 파일에 없거나, 정정한 적이 없거나, 정정한 새 기록이 없습니다. |
| `MULTIPLE_CORRECTIVE_EVENTS`, `CORRECTION_CYCLE` | 새 기록이 여럿이거나 정정이 서로를 가리킵니다. 사람이 골라야 합니다. |

`basis`는 근거입니다. `TDS_DIGITAL_LINK`는 GS1 번호의 변환 규칙, `CBV2_CROSSWALK`는 CBV의 옛 이름표, `ERROR_DECLARATION`은 문서의 오류 선언입니다. `ALREADY_DIGITAL_LINK`는 이미 새 형식이라는 뜻입니다.

**`--disclosure`**를 붙이면 조회 조건과 함께 `warnings`가 나옵니다. `LIMIT_APPLIED`는 건수 제한이 걸린 결과라는 뜻이고, `FILTER_IGNORED_BY_SQL`은 그 조건을 데이터베이스에서 읽은 뒤에 적용했다는 뜻입니다. 결과에는 반영됐지만 읽는 양은 줄지 않습니다. `UNRESOLVED_CORRECTIONS`는 짝이 없는 정정이 있다는 뜻입니다.

<a id="reconcile"></a>
### 두 벌의 기록 견주기(`partnerReconcile`, `snapshotRevisit`)

쓰는 법과 결과의 짜임은 [두 벌의 기록 견주기](epcis.md#reconcile)에 있습니다. `alerts`에 하나라도 있으면 `reviewRequired`가 `true`입니다.

| `alerts`의 `reason` | 무슨 일인가 | 할 일 |
|---|---|---|
| `NO_EVENTS` | 한쪽(`side`)에 사건이 하나도 없어 견준 것이 없습니다. 3으로 끝납니다. | 내보낸 파일과 조회 조건 |
| `NO_EVENT_IN_USE` | 한쪽의 사건이 모두 취소되어 취소 기록만 견줬습니다. | 대체 사건이 빠졌는지 |
| `UNEXPLAINED_CONFLICTS` | 번호는 같은데 내용이 다른 사건이 있습니다. | `unexplainedConflicts`를 상대와 함께 확인 |
| `PARTNER_SET_ASYMMETRY` | 한쪽에만 있는 사건이 있습니다(`partnerReconcile`). | 상대에게 요청하거나, 같은 사건에 다른 `eventID`를 붙였는지 확인 |
| `WITHDRAWN_ON_ONE_SIDE` | 한쪽이 취소한 사건을 다른 쪽이 아직 씁니다(`partnerReconcile`). | 아직 쓰는 쪽에 취소를 알리기 |
| `UNEXPLAINED_VANISHED` | 이전 것에 있던 사건이 취소 기록 없이 나중 것에서 사라졌습니다(`snapshotRevisit`). | 저장소에서 없어진 까닭. 사건은 지우지 않고 취소합니다. |
| `UNEXPLAINED_RESURRECTION` | 취소한 사건이 나중 것에서 취소 기록 없이 다시 쓰입니다(`snapshotRevisit`). | 나중에 내보낸 것에 오류 선언이 빠졌는지 |
| `MISSING_ORIGINALS`, `UNRESOLVED_CORRECTIONS` | 그쪽에 원래 사건이나 대체 사건이 없습니다. | 빠진 파일 |

[문서를 읽을 때](#document)의 이유도 `side`와 함께 나옵니다. `CONTEXT_NOT_READ`는 여기서 `alerts`가 아니라 `notices`에 나옵니다. 그 주소가 정했을 이름이 문서에 있으면 `UNDECLARED_PREFIX` 같은 알림이 따로 나오기 때문입니다.

`unexplainedConflicts`의 `code`입니다. 한 사건에 여럿이면 표에서 위에 있는 것을 적고, 필드마다의 것은 `differences`에 있습니다.

| `code` | 무슨 일인가 | 할 일 |
|---|---|---|
| `CLOCK_SKEW_EXCEEDED` | 사건 시각의 차이가 `--clock-skew-sec`보다 큽니다. | 맞는 시각 찾기. 허용 범위를 늘려 없애지 마세요. |
| `EVENT_ORDER_EXCHANGED` | 시각의 차이는 허용 범위 안이지만, 같은 물건에 관한 두 사건이나 같은 기기나 장소의 두 측정이 양쪽에서 순서가 다릅니다. | 어느 것이 먼저였는지. 추적의 답이 달라집니다. |
| `QUANTITY_OR_SENSOR_DISAGREEMENT` | 수량, 개수나 측정값이 허용 범위를 넘어 다르거나, 한 기기가 한 사건 안에서 잰 값의 순서가 다릅니다. | 원래 기록의 그 줄 |
| `EVENT_PAYLOAD_CONFLICT` | 다른 필드의 값이 다르거나 한쪽에만 있습니다. 일련번호 옆에 적은 로트나 유통기한이 다른 것도 여기에 들어갑니다. | 틀린 쪽을 오류 선언과 새 사건으로 정정 |
| `DECLARATION_CONFLICT` | 양쪽이 모두 취소했지만 까닭, 시각이나 대체 사건이 다릅니다. | 어느 취소가 맞는지 |

`UNEXPLAINED_VANISHED`와 `UNEXPLAINED_RESURRECTION`은 같은 이름의 알림과 같습니다. 취소한 사건의 내용이 양쪽에서 다르면 `withdrawnOn`에 취소한 쪽이 있습니다.

`explainedDifferences`의 `reasons`입니다. 할 일을 적은 것 말고는 그대로 두어도 됩니다.

| `reasons` | 무엇이 다른가 |
|---|---|
| `IDENTIFIER_FORMAT_EQUIVALENT` | 같은 번호를 URN과 웹 주소처럼 다르게 적었습니다. |
| `IDENTIFIER_DETAIL_ON_ONE_SIDE_ONLY` | 번호 옆의 로트나 유통기한을 한쪽만 적었습니다. 로트가 중요하면 다른 쪽에 물어보세요. |
| `VOCABULARY_FORMAT_EQUIVALENT`, `PREFIX_NAME_EQUIVALENT` | 같은 표준 용어나 같은 확장 필드를 다른 표기로 적었습니다. |
| `EQUAL_BY_EVENT_HASH` | 확장 필드의 목록 순서나 `5`와 `"5"`처럼, 표준의 사건 해시가 같게 보는 차이입니다. 좌표처럼 순서에 뜻이 있는 필드이면 확인하세요. |
| `EVENT_ID_ON_ONE_SIDE_ONLY` | 한쪽에 `eventID`가 없어, 내용이 똑같은 것으로 짝을 지었습니다. |
| `EMPTY_FIELD_EQUIVALENT`, `LIST_ORDER_EQUIVALENT`, `LIST_OF_ONE_EQUIVALENT` | 빈 목록을 적은 것과 적지 않은 것, 목록의 순서, 값 하나를 그대로 적은 것과 목록으로 적은 것의 차이입니다. |
| `TIME_FORMAT_EQUIVALENT`, `TIMEZONE_OFFSET_REPRESENTATION` | 같은 순간을 다르게 적었거나 `eventTimeZoneOffset`만 다릅니다. |
| `CLOCK_SKEW_WITHIN_TOLERANCE` | 시각의 차이가 `--clock-skew-sec` 안입니다. 사건 시각의 차이는 `clockSkewSeconds`에 있습니다. |
| `UNIT_CONVERSION_EQUIVALENT` | 같은 양을 다른 단위로 적었습니다. |
| `MEASUREMENT_WITHIN_TOLERANCE` | 양이나 측정값의 차이가 `--unit-tolerance` 안입니다. |
| `RETRACTED_BY_ERROR_DECLARATION`, `RETRACTED_ON_LEFT_BY_ERROR_DECLARATION` | 차례로 오른쪽(나중)이나 왼쪽만 취소한 사건입니다. 대체 사건은 `correctiveEventIDs`에 있습니다. `partnerReconcile`에서는 `WITHDRAWN_ON_ONE_SIDE`로도 알립니다. |
| `RETRACTED_ON_LEFT_UNKNOWN_ON_RIGHT`, `RETRACTED_ON_RIGHT_UNKNOWN_ON_LEFT` | 한쪽이 취소했고 다른 쪽에는 처음부터 없는 사건입니다. |
| `APPEARED_ALREADY_RETRACTED` | 이전 것을 내보낸 뒤에 적었다가 취소한 사건입니다(`snapshotRevisit`). |

<a id="cbv-codes"></a>
## CBV 검사 코드(`cbv validate`)

`findings`의 `code`입니다. `compliant`는 보낼 때, `compatible`은 받을 때 쓰는 기준입니다. 오류가 하나라도 있으면 `valid`가 `false`이고 2로 끝납니다. 경고만 있으면 0입니다. 표에서 둘이 다르면 `compliant` / `compatible` 순서로 적었습니다.

**용어**

| `code` | 무슨 일인가 | 결과 |
|---|---|---|
| `UnknownTerm` | 표준에 없는 이름입니다. 철자, 대소문자, 쓴 필드를 확인하세요. | 오류 |
| `WrongVocabulary` | 다른 종류의 용어입니다. 예를 들어 업무 단계 자리에 상태를 적었습니다. | 오류 |
| `RemovedTerm` | CBV 2.0에서 없어진 용어(`transforming`)입니다. 실제 업무 단계를 고르세요. | 오류 |
| `ReservedNamespace` | GS1의 이름 공간에 GS1이 정하지 않은 용어를 적었습니다. 회사의 용어는 회사의 접두사로 적으세요. | 오류 |
| `LegacyUrn` | 옛 URN 표기입니다. `cbv normalize`로 바꾸세요. | 오류 |
| `CurieRequiresWeb` | 접두사로 줄인 표기입니다. `cbv normalize --to web`으로 바꾸세요. | 오류 |
| `InvalidTerm` | 용어 자리가 비어 있거나 문자열이 아닙니다. | 오류 |
| `UnboundPrefix` | 접두사가 `@context`에 선언되지 않았습니다. | 오류 |
| `MeasurementURI` | 회사가 만든 측정 종류는 웹 주소나 선언한 접두사로 적어야 합니다. | 오류 |
| `PrivateTerm` | 회사가 만든 용어입니다. 뜻을 거래처와 확인하세요. 측정 종류는 두 기준 모두 경고입니다. | 오류 / 경고 |
| `DeprecatedTerm` | 옛 메시지를 위해 남겨 둔 용어입니다. | 경고 |
| `UnknownCbvAttribute` | `cbvmda:`를 붙인 이름이 CBV에 없습니다. 철자를 고치거나, 회사의 필드라면 회사의 접두사로 적으세요. | 오류 |
| `LocationAttributeInIlmd` | 장소나 당사자의 속성을 `ilmd`에 적었습니다. | 오류 / 경고 |
| `DeprecatedUnit` | 수량의 단위(`uom`)가 폐지되었거나 삭제 예정인 코드입니다. `KG`는 `KGM`으로 적으세요. 다른 코드는 원래 적으려던 단위를 확인해 바꾸세요. | 경고 |

수량의 단위 가운데 이 도구의 표에 없는 코드는 틀렸다고 하지 않고 `unreviewedUnits`에 코드와 건수를 적습니다. 맞는 코드인지는 UN/CEFACT 권고 20에서 확인하세요([설명](cbv.md#amount-units)).

**번호와 사건 ID**

| `code` | 무슨 일인가 | 결과 |
|---|---|---|
| `IdentifierSyntax` | GS1 번호의 자릿수, 글자, 검증 숫자가 틀렸습니다. `urn:epcglobal:`로 시작하지만 GS1이 정하지 않은 이름은 `compatible`에서 경고입니다. | 오류 |
| `IdentifierNotEncoded` | 번호에 주소에 쓸 수 없는 글자(한글 등)가 있습니다. 퍼센트 표기로 적으세요. | 경고 |
| `ContainerInItself` | 용기가 자기 내용물 목록에 다른 표기로 들어 있습니다. | 오류 |
| `IdentifierRole` | 그 자리에 맞는 종류의 번호가 아닙니다. 예를 들어 물건 자리에 장소 번호를 적었거나, 장소·당사자·거래 자리에 상자 번호의 웹 주소를 적었습니다. | 오류 |
| `PlaceInOtherScheme` | 장소(`readPoint`, `bizLocation`, `type`이 `location`인 출발지와 도착지)를 자산 번호(GIAI)나 상자 번호(SSCC) 같은 다른 종류의 EPC URN으로 적었습니다. 표준이 허용하지만 권하지 않습니다. 장소 번호(SGLN)로 적으세요. | 경고 |
| `PartyInOtherScheme` | 소유자나 점유자를 자산 번호(GIAI)나 서비스 관계 번호(GSRN) 같은 다른 종류의 EPC URN으로 적었습니다. 표준이 허용하지만 권하지 않습니다. 당사자 번호(PGLN)로 적으세요. | 경고 |
| `TransactionInOtherScheme` | 거래 번호(`bizTransaction`)를 상자 번호(SSCC) 같은 다른 종류의 EPC URN으로 적었습니다. 표준이 허용하지만 권하지 않습니다. 문서 번호(GDTI), 서비스 관계 번호(GSRN)나 회사가 정한 주소로 적으세요. | 경고 |
| `RawTag` | 태그 안의 값을 그대로 적은 `urn:epc:raw:`입니다. 물건의 번호가 아닙니다. 표준은 태그에서 EPC를 읽을 수 없을 때만 허용합니다. | 경고 |
| `DigitalLinkNotRead` | 다른 도메인의 GS1 Digital Link처럼 보이지만 번호를 읽을 수 없습니다. | 경고 |
| `LegacyPartySGLN` | 소유자나 점유자를 옛 방식대로 장소 번호(SGLN)로 적었습니다. URN과 웹 주소를 같게 봅니다. 당사자 번호(PGLN)로 바꾸고, 장소로 소유자를 짐작하지 마세요. | 경고 |
| `NoEventID` | `eventID`가 없습니다. 나중에 이 사건을 정정할 수 없습니다. | 경고 / 없음 |
| `EventIDShape` | `eventID`가 UUID URN도 CBV 해시 ID도 아닙니다. | 오류 / 경고 |
| `EventHashNotRecomputed` | sha-256이 아닌 해시 ID라 이 도구로는 맞는지 확인할 수 없습니다. sha-256 ID도 이 명령은 모양만 봅니다. 내용과 맞는지는 `epcis hash`로 확인하세요. | 경고 |

**업무와 상태**

| `code` | 무슨 일인가 | 결과 |
|---|---|---|
| `MissingBizStep` | 업무 단계가 없습니다. | 오류 / 없음 |
| `DidNotOccurWithCorrection` | 일어나지 않은 사건이라는 오류 선언에 대체 사건을 적었습니다. | 오류 / 경고 |
| `ReceivingInTransit` | 도착한 물건의 상태가 운송 중입니다. | 경고 |
| `CompletenessUse` | 완전성 상태를 맞지 않는 사건에 적었습니다. | 오류 / 경고 |
| `VerifyByInspection` | `completeness_verified`는 검사(`inspecting`) 사건에서만 정합니다. | 오류 / 경고 |
| `InferByObservation` | `completeness_inferred`는 `ObjectEvent`의 `OBSERVE`에서만 정합니다. | 오류 / 경고 |
| `AggregationStateTarget` | 포장 사건에 지속 상태를 적었습니다. 용기와 물건 가운데 어느 것의 상태인지 알 수 없습니다. | 오류 |

**센서**

| `code` | 무슨 일인가 | 결과 |
|---|---|---|
| `UnitMismatch` | 측정 종류와 단위가 맞지 않습니다. | 오류 |
| `UnitNotChecked` | 검토한 단위표에 없는 조합이라 확인하지 못했습니다. | 경고 |
| `UnitWithoutQuantity` | 수치 없이 단위만 있습니다. | 오류 |
| `ComponentFields`, `MeanRequired`, `PercentilePair` | 함께 있어야 할 값이 없습니다. 차례로 `component`에는 숫자 값과 단위, `sDev`에는 `meanValue`, `percRank`에는 `percValue`가 필요합니다. | 오류 |
| `ExclusiveSensorSubjects` | 한 보고에 미생물과 물질을 함께 적었습니다. | 오류 |
| `SubstanceIdentifier`, `TaxonomyIdentifier` | 물질이나 미생물의 주소가 CBV가 정한 형식이 아닙니다. | 오류 / 경고 |
| `AlertValue` | 경보(`exception`)에 `booleanValue`나 `uriValue` 하나가 필요합니다. | 오류 / 경고 |
| `SensorTimeAfterEvent` | 센서 시각이 사건 시각보다 늦습니다. | 오류 / 경고 |
| `SensorFieldTwice` | 같은 필드를 `sensorMetadata`와 `sensorReport`에 모두 적었습니다. 한 곳에만 남기세요. | 오류 / 경고 |

**문서**

| `code` | 무슨 일인가 | 결과 |
|---|---|---|
| `EPCISProfile` | EPCIS 문서로 읽을 수 없습니다. 이유는 `message`에 있습니다. | 오류 |
| `Conflict` | 같은 `eventID`에 내용이 다른 사건이 있습니다. | 오류 |
| `NoEvents` | 사건이 없어 검사한 것이 없습니다. 3으로 끝납니다. | 경고 |
| `NameWithoutPrefix`, `ContextNotRead`, `UnreadField` | [문서를 읽을 때](#document)의 `NAME_WITHOUT_PREFIX`, `CONTEXT_NOT_READ`, `UNREAD_FIELD`와 같습니다. | 경고 |
| `AbsentOriginal`, `UnresolvedCorrection` | 오류 선언의 원래 사건이나 대체 사건이 파일에 없습니다. | 경고 |

`gs1:`을 붙인 이름은 이 도구에 목록이 없어 대조하지 않습니다. `cbv validate`는 이를 따로 알리지 않고, `validate`가 `GS1_NAME_NOT_COMPARED`로 알립니다. 지적은 200건까지 보여 줍니다. 그 뒤에 나온 오류는 경고 자리에 넣어 보여 줍니다.

<a id="convert"></a>
## 변환과 연결

바꿀 수 없으면 값을 짐작하지 않고 2로 끝납니다.

| 명령 | `code`나 `reason` | 무슨 일인가 |
|---|---|---|
| `convertUnit` | `UNKNOWN_UNIT` | [단위표](cbv.md#unit-table)에 없는 단위 코드입니다. |
| `convertUnit` | `DEPRECATED_UNIT` | 폐지된 단위 코드입니다. |
| `convertUnit` | `INCOMPATIBLE_DIMENSION`, `INCOMPATIBLE_MEASUREMENT` | 길이와 무게처럼 서로 다른 양이거나, 단위는 같아 보여도 재는 것이 다릅니다. |
| `convertUnit` | `AFFINE_RATIO_DISALLOWED` | `--no-affine`을 주었는데 섭씨·화씨처럼 0의 자리가 다른 단위입니다. |
| `convertUnit` | `BELOW_ABSOLUTE_ZERO` | 절대 영도보다 낮은 온도입니다. |
| `convertUnit` | `OUT_OF_RANGE` | 값이 너무 크거나 작아 환산할 수 없습니다. 답으로 냈다면 무한대가 되거나, 0이 아닌 양이 0이 되거나, 0에 너무 가까워 뒷자리가 사라집니다. |
| `dl` | `CheckDigitMismatch`, `InvalidIdentifier` | 검증 숫자가 틀렸거나 자릿수나 글자가 맞지 않습니다. |
| `dl` | `GcpLengthRequired` | URN으로 바꾸려면 회사 코드의 길이가 필요합니다. |
| `dl` | `UnsupportedScheme`, `UnsupportedDomain` | 이 도구가 바꾸지 않는 종류의 번호나 도메인입니다. |
| `cbv lookup` | `UnknownTerm`, `WrongVocabulary` | 표준에 없거나 다른 종류의 용어입니다. |

`auditUnit`의 `status`는 네 가지입니다. `active-reviewed`는 검토한 단위입니다. `deprecated`와 `marked-for-deletion`은 쓰지 말아야 할 코드이며 2로 끝납니다. `unreviewed`는 이 도구가 검토하지 않은 코드이며 0으로 끝나고 `reviewRequired`가 `true`입니다. `--file`로 준 문서에 사건이 하나도 없으면 `ok`가 `null`이고 `NO_EVENTS`로 알리며 3으로 끝납니다. 사건은 있는데 단위 코드가 없으면 0입니다.

`cbv party`는 조건이 하나라도 빠지면 연결을 보류하고 2로 끝납니다.

| `reason` | 무슨 일인가 |
|---|---|
| `SingleShipmentRequired` | 출하 사건 하나만 든 파일이 아닙니다. |
| `ShipmentReview` | 그 사건이 `cbv validate --profile compatible`을 통과하지 못합니다. |
| `OwnerCount`, `OwnerKey` | 받는 소유자(`owning_party`)가 하나가 아니거나 번호를 읽을 수 없습니다. |
| `NoActiveMapping`, `OverlappingMappings` | 사건 시각에 유효한 연결표의 줄이 없거나 둘 이상입니다. |
| `ApprovalRequired` | 연결표의 줄을 아직 승인하지 않았습니다. |
| `EntityContext`, `RegistrationRequired`, `RegistrationMismatch` | 법인 파일의 형식이 다르거나, 등록 번호가 없거나, 연결표와 다릅니다. |

`tableReport`에 `DimensionConflict`나 `MissingLabel` 같은 코드가 나오면 설치된 표가 손상된 것입니다. 다시 설치하세요.

<a id="signature"></a>
## 검증 기록과 서명

각 결과의 뜻과 사용 순서는 [서명 확인](signing.md#verify)에 있습니다. 아래는 이름으로 찾는 표입니다.

| `code`나 `reason` | 무슨 일인가 | 종료 코드 |
|---|---|---:|
| `MISSING_PROOF`, `PROOF_MISSING` | 공개키를 주었는데 파일에 서명이 없습니다. | 2 |
| `INVALID_SIGNATURE`, `PROOF_INVALID` | 서명이 맞지 않습니다. 파일이 바뀌었거나 다른 키입니다. | 2 |
| `SIGNER_NOT_ISSUER` | 키의 주인과 발행자가 다릅니다. | 2 |
| `EXPIRED`, `NOT_YET_VALID`, `PROOF_EXPIRED` | 문서나 서명의 유효 기간이 지났거나 아직 시작하지 않았습니다. | 2 |
| `PROOF_FROM_FUTURE` | 서명한 시각이 확인하는 시각보다 늦습니다. 두 컴퓨터의 시계를 확인하세요. | 2 |
| `VERIFICATION_METHOD_MISMATCH`, `VERIFICATION_METHOD_KEY_MISMATCH`, `PURPOSE_MISMATCH`, `CONTEXT_MISMATCH` | 서명에 적힌 키 이름, 용도, `@context`가 여러분이 준 값이나 문서와 다릅니다. | 2 |
| `INVALID_DOCUMENT`, `INVALID_PROOF`, `INVALID_PROOF_VALUE`, `MISSING_PROOF_VALUE`, `INVALID_PROOF_PURPOSE`, `INVALID_VERIFICATION_METHOD`, `CANONICALIZATION_ERROR` | 문서나 서명의 형식이 잘못되어 확인할 수 없습니다. 보낸 쪽에 다시 요청하세요. | 2 |
| `UNSUPPORTED_PROOF_TYPE`, `UNSUPPORTED_CRYPTOSUITE`, `UNSUPPORTED_PROOF_SET`, `UNSUPPORTED_PROOF_CHAIN`, `PROOF_NOT_SUPPORTED` | 이 도구가 읽지 않는 서명 방식입니다. 틀렸다는 뜻이 아니라 확인하지 못한 것입니다. | 3 |
| `KEY_OWNER_NOT_STATED` | 서명은 맞지만 누구의 키인지 말하지 않았습니다. `--key-owner`를 주세요. | 0 |
| `SIGNATURE_NOT_CHECKED`, `PROOF_NOT_VERIFIED` | 공개키를 주지 않아 서명을 확인하지 않았습니다. | 0 |
| `CONTEXT_ADDED_AFTER_SIGNING` | 서명한 뒤에 누가 `@context`를 덧붙였습니다. 필드의 뜻이 달라질 수 있습니다. | 0 |
| `CREDENTIAL_STATUS_NOT_CHECKED` | 폐지됐는지 확인하지 않았습니다. 이 도구는 폐지 목록을 내려받지 않습니다. | 0 |
| `UNEXPECTED_PROOF_PURPOSE` | 다른 용도로 만든 서명입니다. 받아들이려면 `--proof-purpose`를 주세요. | 0 |
| `VALIDITY_NOT_UNDERSTOOD` | 유효 기간의 시각을 읽을 수 없습니다. | 0 |

`notices`에는 다음 이름이 나옵니다. `VALIDITY_NOT_STATED`와 `NO_ISSUER_STATED`는 유효 기간이나 발행자가 적혀 있지 않다는 뜻입니다. `OTHER_PROOFS_NOT_CHECKED`는 다른 서명이 더 있지만 보지 않았다는 뜻이고, `FIELDS_NOT_EVALUATED`는 이 도구가 판단하지 않는 필드가 있다는 뜻입니다. `CREDENTIAL_STATUS_STATED_BY_CALLER`는 폐지 여부를 여러분이 말한 대로 적었다는 뜻입니다.

**증명서(`dte verify`)**의 `errors[].code`이며 모두 2로 끝납니다.

| `code` | 무슨 일인가 |
|---|---|
| `CONTEXT` | 봉투의 `@context`가 정해진 순서가 아니거나, 이 도구가 모르는 주소가 들어 있습니다. |
| `ISSUER_ID`, `ISSUER_NAME`, `ISSUER_TYPE` | 발행자의 ID, 이름, 종류가 없거나 형식이 틀렸습니다. |
| `VALID_FROM`, `VALID_UNTIL`, `VALIDITY_ORDER` | 유효 기간의 시각이 틀렸거나 끝이 시작보다 이릅니다. |
| `INVALID_CREDENTIAL`, `EPCIS_PROFILE` | 봉투의 형식이 틀렸거나, 안에 든 사건을 EPCIS로 읽을 수 없습니다. |
| `EVENT_MODIFIED`, `EVENT_EXTRA`, `SOURCE_MISMATCH` | `--source`로 준 원본과 비교해 사건이 바뀌었거나, 원본에 없는 사건이 있거나, 전체가 다릅니다. `path`가 `@context`인 `SOURCE_MISMATCH`는 사건의 글자는 같지만 접두사, 자료형, 이름의 뜻이 원본과 다르다는 뜻입니다. |

원본의 일부만 든 봉투는 `SOURCE_SUBSET`으로 경고하고 0으로 끝납니다. 서명이 없는 봉투는 `UNSIGNED_ENVELOPE`로 알립니다.

<a id="dte-wrap"></a>
**봉투 만들기(`dte wrap`)**는 만든 봉투를 `dte verify`와 같은 방법으로 한 번 읽어 봅니다. 거절될 봉투는 내지 않고, 이유를 표준 오류에 적은 뒤 1로 끝납니다. 다음과 같은 때입니다.

- 문서가 선언하지 않은 이름이나 접두사를 쓰고, 그 뜻이 적혀 있을지 모르는 다른 `@context` 주소가 문서에 있습니다. 이 도구는 그 주소를 내려받지 않고 봉투에도 담지 않습니다. 접두사를 문서에 직접 선언하세요.
- 한 문서가 선언한 접두사, 자료형, 이름을 다른 문서가 선언 없이 썼습니다. 봉투의 `@context`는 하나라서 그 뜻이 다른 문서의 값에도 붙습니다. 두 문서에 똑같이 선언하거나 봉투를 따로 만드세요.
- 두 문서가 같은 접두사나 이름을 서로 다르게 선언했거나, GS1의 주소가 서로 다릅니다. 똑같이 맞추거나 봉투를 따로 만드세요.
- `--verification-method`에 적은 `did:key`가 서명하는 키가 아닙니다. 서명하는 키의 `did:key`를 적으세요.

`--valid-until`이 이미 지났거나(`EXPIRED`) `--created`가 지금보다 늦으면(`PROOF_FROM_FUTURE`) 봉투는 만들고 0으로 끝나지만, 표준 오류에 그 이름을 적습니다. 지금 `dte verify`로 확인하면 2로 끝나는 봉투입니다. 아직 시작하지 않은 유효 기간은 일부러 적은 것으로 보고 알리지 않습니다.

**가리기**에서 `GUESSABLE_HASHES`는 비밀값 없이 가려서 번호를 하나씩 넣어 보면 맞힐 수 있다는 경고입니다. `UNMAPPED_PARTY`는 연결표에 없는 거래처가 있다는 알림입니다. `dte prove`의 `NO_GOODS_OR_EVENT_MATCHED`는 장소나 품목만 맞고 물건이나 사건은 맞지 않았다는 뜻입니다. `--original`로 준 문서에 사건이 없으면 비교한 것이 없으므로 `NO_EVENTS`로 알리고 3으로 끝납니다.

<a id="sd-jwt-codes"></a>
**일부만 보여 주는 증명서(`dte sd-sign`, `sd-disclose`, `sd-verify`)**의 이름입니다. 쓰는 법은 [일부만 보여 주기](signing.md#sd-jwt)에 있습니다. 위의 두 표에 있는 이름은 여기서도 같은 뜻입니다.

만들 때의 알림은 표준 오류에만 나오고, 남에게 줄 파일에는 들어가지 않습니다.

| 이름 | 무슨 일인가 | 할 일 |
|---|---|---|
| `HIDDEN_VALUE_STILL_SHOWN` | 가린 필드의 번호를 보이는 다른 필드에서 읽을 수 있습니다. 표기가 달라도, 문의 번호에 든 장소의 번호여도 찾습니다. 글로 적은 로트 같은 값은 찾지 못합니다. | 숨겨야 하는 값이면 그 필드도 `--hide`로 가리기 |
| `HIDDEN_VALUE_GUESSABLE` | `eventID`가 사건 내용의 해시라서, 값을 하나씩 넣어 보면 가린 값을 맞힐 수 있습니다. | 숨기는 것이 중요하면 `eventID`를 UUID로 적어 다시 서명 |
| `NOTHING_TO_REVEAL`, `FIELD_IN_NO_EVENT` | `--reveal`이나 `--disclose-field`로 적은 필드가 어느 사건에도 없습니다. | 철자, 대소문자, 0부터 세는 사건 번호 |

`sd-verify`의 이름입니다.

| 이름 | 무슨 일인가 | 종료 코드 |
|---|---|---:|
| `FIELDS_REDACTED` | 가린 필드가 있습니다. 가짜 해시를 섞은 파일이면 실제보다 많이 셉니다. 가린 것이 무엇인지는 확인하지 않았습니다. | 0 |
| `RULES_NOT_CHECKED` | EPCIS가 요구하는 필드가 보이지 않습니다. 가려진 것일 수 있어 그 규칙은 확인하지 못했습니다. | 0 |
| `HIDDEN_OUTSIDE_EVENTS` | 사건 밖에 가린 것이 있습니다. 유효 기간의 끝이나 폐지 목록일 수 있으므로 `authenticated`가 되지 않습니다. 보낸 쪽에 그 필드를 요청하세요. | 0 |
| `SELECTIVE_SUBSET` | `--source`로 준 원본의 필드 일부가 가려져 있습니다. 보이는 것은 원본과 같습니다. | 0 |
| `DIGESTS_BEYOND_SOURCE` | 원본의 필드로 설명되지 않는 해시가 있습니다. 섞어 넣은 가짜이거나, 원본에 없는 필드입니다. | 0 |
| `INVALID_JWS`, `INVALID_TYP`, `INVALID_VCT`, `INVALID_DTE`, `INVALID_SD_ARRAY`, `INVALID_SD_DIGEST`, `INVALID_DISCLOSURE`, `INVALID_NBF`, `INVALID_EXP`, `INVALID_IAT`, `DEPTH_EXCEEDED` | 파일의 형식이 잘못되어 확인할 수 없습니다. 보낸 쪽에 다시 요청하세요. | 2 |
| `UNSUPPORTED_ALG`, `UNSUPPORTED_SD_ALG`, `UNSUPPORTED_CRIT`, `UNSUPPORTED_ARRAY_DISCLOSURE`, `UNSUPPORTED_KB_JWT` | 표준은 허용하지만 이 도구가 읽지 않는 방식입니다. 확인하지 못했으므로 받아들이지 않습니다. | 2 |
| `UNUSED_DISCLOSURE`, `DUPLICATE_DISCLOSURE`, `DUPLICATE_SD_DIGEST`, `CLAIM_COLLISION`, `FORBIDDEN_CLAIM_KEY` | 서명한 해시와 이어지지 않는 필드, 두 번 적힌 필드나 해시, 이미 있거나 쓸 수 없는 이름이 있습니다. 표준이 거절하라고 정한 파일이니 믿지 마세요. | 2 |
| `ISSUER_MISMATCH`, `ID_MISMATCH` | 서명에 적힌 발행자나 ID가 안에 든 증명서와 다릅니다. | 2 |

**검증 기록(`verifyReceipt`, `withdrawalImpact`)**

| `code`나 `reason` | 무슨 일인가 | 종료 코드 |
|---|---|---:|
| `RECEIPT_MISMATCH` | 검증 기록이 문서나 자기 해시와 맞지 않습니다. 어느 부분인지는 `mismatches`에 있습니다([설명](cbv.md#receipt)). | 2 |
| `RECEIPT_NOT_CONFIRMED` | 문서와 비교하지도, 서명을 확인하지도 않았습니다. `--file`이나 `--verify-key`를 주세요. | 0 |
| `RECORDED_VERDICT_FAILED` | 검증 기록에 적힌 판정이 불합격입니다. `valid`는 검증 기록에 관한 값이고 문서에 관한 값이 아닙니다. | 0 |
| `RECORDED_VERDICT_EMPTY` | 사건이 없는 문서의 검증 기록입니다. 검증 기록은 온전하지만 확인한 사건이 없습니다. 사건 수는 `verdict.events`에 있습니다. | 0 |
| `RECORDED_VERDICT_NOT_READABLE` | 검증 기록에서 합격 여부를 읽을 수 없습니다. | 0 |
| `REPORT_NOT_COMPARED` | 검증 기록을 둘러싼 보고서의 일부를 비교하지 못했습니다. `receipt.verdict`를 읽으세요. | 0 |
| `OLDER_MASK` | 옛 버전이 가린 파일이라 숨겨야 할 필드가 보일 수 있습니다. 남에게 주지 마세요. | 0 |
| `DOCUMENTS_NOT_COMPARED` | 서명만 확인하고 원본과는 비교하지 않았습니다. `notices`에 나옵니다. | 0 |
| `RECEIPT_INCONSISTENT`, `SIGNATURE_NOT_VALID` | `withdrawalImpact`에 준 검증 기록이 자기 해시나 서명과 맞지 않습니다. | 2 |

`withdrawalImpact`의 `because`는 검증 기록을 다시 봐야 하는 이유입니다. 다시 볼 것이 있으면 2로 끝납니다.

| `because` | 무슨 일인가 |
|---|---|
| `rule-reported` | 철회한 규칙이 이 문서에서 지적을 냈습니다. |
| `rule-may-have-missed` | 철회한 규칙이 잘못을 놓쳤을 수 있습니다. |
| `findings-not-named` | 검증 기록에 규칙 이름이 없어 그 규칙이 지적했는지 알 수 없습니다. |
| `ruleset-not-listed` | 이 버전이 모르는 규칙 묶음으로 만든 검증 기록입니다. |
| `receipt-inconsistent`, `signature-not-valid` | 검증 기록이 자기 해시나 서명과 맞지 않습니다. |

<a id="log"></a>
## 투명성 로그

사용 순서는 [투명성 로그](signing.md#log)에 있습니다.

| `code`나 `reason` | 무슨 일인가 | 종료 코드 |
|---|---|---:|
| `UNANCHORED_ROOT` | 계산은 맞지만 그 로그를 믿을 근거가 없습니다. 로그의 공개 키를 `--verify-key`로 주거나, 따로 받아 둔 대표값과 항목 수를 `--root`와 `--tree-size`로 주세요. | 3 |
| `LOG_MISMATCH` | 로그의 항목이 옆에 적힌 해시와 맞지 않거나 모르는 필드가 있습니다. 자리는 `path`에 있습니다. | 2 |
| `TREE_HEAD_MISMATCH`, `INVALID_TREE_HEAD_SIGNATURE` | 서명한 머리가 로그와 다르거나 그 서명이 맞지 않습니다. | 2 |
| `MISSING_SIGNED_TREE_HEAD` | 공개키를 주었는데 서명한 머리가 없습니다. | 2 |
| `ARTIFACT_DIGEST_MISMATCH`, `ARTIFACT_SCHEMA_MISMATCH`, `LEAF_HASH_MISMATCH` | 준 파일이나 기록 시각이 로그에 넣은 것과 다릅니다. | 2 |
| `INCLUSION_PROOF_INVALID`, `ROOT_MISMATCH`, `TREE_SIZE_MISMATCH` | 항목이 그 로그에 들어 있다는 계산이 맞지 않거나, 대표값이나 항목 수가 여러분이 가진 것과 다릅니다. | 2 |
| `CONSISTENCY_PROOF_INVALID`, `SIZE_MISMATCH` | 옛 로그가 지금 로그의 앞부분이 아니거나 항목 수가 다릅니다. | 2 |
| `INVALID_RECEIPT`, `INVALID_ARTIFACT`, `INVALID_RECORDED_AT`, `INVALID_LEAF_HASH`, `INVALID_ROOT_HASH`, `INVALID_AUDIT_PATH`, `INVALID_CONSISTENCY_PROOF`, `INVALID_CONSISTENCY_PATH`, `INVALID_OLD_ROOT`, `INVALID_NEW_ROOT`, `UNSUPPORTED_HASH_ALGORITHM` | 증명 파일이나 준 값의 형식이 틀렸습니다. | 2 |
| `TREE_HEAD_NOT_SIGNED` | 만든 로그에 서명이 없습니다. 받는 쪽은 믿을 근거를 따로 받아야 합니다. | 0 |
| `EXISTING_LOG_NOT_SIGNED` | 서명한 적이 없는 로그에 처음 서명했습니다. 전에 든 항목이 바뀌지 않았는지는 알 수 없습니다. | 0 |
| `NO_EVENTS` | 이번에 넣은 파일 가운데 사건이 없는 EPCIS 문서가 있습니다. `examples`의 `index`가 그 항목의 번호입니다. 로그는 만듭니다. | 0 |

`notices`는 여러분이 준 값에 기대는 부분을 알려 줍니다. `TREE_SIZE_NOT_STATED`는 항목 번호와 항목 수가 파일에 적힌 말일 뿐이라는 뜻입니다. `RECORDED_TIME_RESTS_ON_ROOT`와 `RECORDED_TIME_NOT_PROTECTED`는 기록 시각을 대표값의 출처만큼만 믿을 수 있거나, 옛 로그 형식이라 보호하지 않는다는 뜻입니다. `ENTRY_NOT_CHECKED`는 로그에 든 파일 자체의 서명이나 기간은 확인하지 않았다는 뜻입니다. `ROOTS_FROM_CALLER`는 두 대표값을 여러분이 준 그대로 믿었다는 뜻입니다.

<a id="check"></a>
## 파일 점검(`check`)

읽지 못한 파일은 `skipped`에 이유와 함께 나옵니다. 그 파일은 점검하지 않은 것이므로 3으로 끝납니다. `--fail-on-finding`을 주었고 다른 파일에 지적이 있으면 2입니다. 점검 항목은 [점검 항목 설명](controls.md)에 있습니다.

| `reason` | 무슨 일인가 | 할 일 |
|---|---|---|
| `INVALID_UTF8` | UTF-8이 아닙니다. 한국어 Windows에서 만든 파일은 CP949인 경우가 많습니다. | UTF-8로 다시 저장 |
| `BINARY_FILE` | 글자 파일이 아닙니다. 표시 없는 UTF-16도 여기에 들어갑니다. | UTF-8로 다시 저장 |
| `OVERSIZED_FILE` | 4 MiB를 넘습니다. | `pg_dump --schema-only`로 구조만 저장 |
| `BUDGET_EXCEEDED` | 파일이 너무 많거나 합쳐서 64 MiB를 넘습니다. | `--project`에 데이터베이스 폴더만 지정 |
| `UNSUPPORTED_FORMAT` | 압축한 덤프나 템플릿처럼 읽지 않는 형식입니다. | 풀어서 `.sql`로 저장 |
| `SYMLINK_OUTSIDE_ROOT` | 프로젝트 폴더 밖을 가리키는 링크입니다. | 그 폴더를 따로 점검 |
| `UNREADABLE_FILE` | 열 수 없습니다. | 접근 권한 |

<a id="exit-codes"></a>
## 종료 코드

| 코드 | 뜻 | 예 |
|---:|---|---|
| 0 | 명령이 끝났습니다. **검토할 것이 남아 있을 수 있습니다.** | `trace`가 `reviewRequired: true`를 내도 0입니다. |
| 1 | 입력이나 명령줄이 잘못됐거나, 이 도구가 읽지 못하는 형식이거나, 데이터베이스를 읽지 못했습니다. | 없는 파일, 잘못된 JSON, 모르는 옵션, `validate`가 찾은 오류 |
| 2 | 검사 결과가 "아니오"입니다. | 해시 불일치, 서명 불일치, CBV 오류, 보류된 연결, 바꿀 수 없는 단위, 한계를 벗어난 센서 값, `fold`에서 짝이 없는 정정 |
| 3 | 확인한 것이 없거나 판단하기에 너무 적습니다. | `validate`, `cbv validate`, `hash`에 준 사건이 없는 문서, 읽지 못한 파일이 있는 점검, 센서 한계와 비교하지 못한 값, 한쪽에 사건이 없는 대조, 믿을 근거가 없는 로그 |

`trace`나 `query`처럼 검사가 아닌 명령은 사건이 없는 문서에도 0으로 끝나고, 그 사실을 `alerts`나 표준 오류에 적습니다.

종료 코드 3과 아래의 `--fail-on-review`는 v0.15.0에서 생겼습니다. 그 전 버전은 0, 1, 2만 썼습니다.

자동화에서는 종료 코드만 보고 넘기지 말고 `--fail-on-review`를 붙이세요. 검토할 것이 있으면 `trace`, `statusBasis`, `lineageLeadTime`, `blastRadius`, `weightedBlastRadius`, `judgmentProfile`, `sensorTraceAnomaly`, `partnerReconcile`, `snapshotRevisit`이 2로 끝납니다. 견줄 사건이 없거나 다 확인하지 못했으면 3이므로, 0이 아니면 모두 멈추게 하세요. 이유 한 줄은 이 옵션이 없어도 표준 오류에 나옵니다.

```sh
node scripts/epcis.cjs trace --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R8 --fail-on-review  # 종료 코드 2
```

```text
epcis: review required — 1 reason(s): ROOT_NOT_OBSERVED
```

<a id="errors"></a>
## 오류 메시지

| 코드 | 뜻 | 할 일 |
|---|---|---|
| `InvalidInput` | 표준이나 이 도구의 규칙에 맞지 않습니다. 어느 필드인지 함께 나옵니다. | 그 필드를 고칩니다. |
| `Unsupported` | 표준은 허용하지만 이 도구가 처리하지 않습니다. 문서가 틀렸다는 뜻이 아닙니다. | [다른 도구](../README.md#scope)를 확인합니다. |
| `TooLarge` | 크기나 건수 한도를 넘었습니다. | 안내에 나온 대로 기간이나 로트로 나눕니다. |
| `Conflict` | 같은 `eventID`에 내용이 다른 사건이 이미 있습니다. 파일을 읽을 때는 사건 ID와 다른 필드가 함께 나옵니다. 한 사건에 서로 다른 오류 선언이 둘 있을 때, 접두사를 선언하지 않고 저장한 사건을 선언이 있는 문서로 다시 보낼 때도 나옵니다. | 어느 쪽이 맞는지 확인하고, 틀린 쪽은 오류 선언으로 정정합니다. 서로 다른 사건이면 하나에 다른 `eventID`를 줍니다. |
| `Unavailable` | 데이터베이스에 접속하지 못했거나, 권한이 없거나, 시간 안에 끝나지 않았습니다. | [데이터베이스에서 읽을 때](#database)를 봅니다. |

`validate`는 이 코드를 `errors`에 냅니다. 다른 명령은 `자리 — 설명` 한 줄을 표준 오류에 내고 1로 끝납니다. HTTP 서버는 `Conflict`에 409, `TooLarge`에 413, `Unavailable`에 503, 나머지에 400을 돌려주며 같은 설명을 `detail`에 넣습니다.

<a id="limits"></a>
## 크기 한도

| 대상 | 한도 |
|---|---|
| 입력 파일 | `.json` 또는 `.jsonld`, 파일마다 4 MiB, 한 번에 16개 |
| 수집 문서(`EPCISDocument`) | 사건 1,000건. 넘으면 `eventList`를 나눠 파일마다 `--file`로 줍니다. |
| 조회 결과 문서(`EPCISQueryDocument`) | 사건 10,000건 |
| 사건의 확장 필드 | 20단계, 사건마다 값 20,000개 |
| 물건, 장소, 사건의 번호 | 1,000바이트 |
| PostgreSQL 조회 | 사건 10,000건. 넘으면 `--ge-event-time`, `--lt-event-time`, `--around`로 줄입니다. |
| 검증 기록, 판정, 투명성 로그, 서명하거나 가린 파일 | 64 MiB |
| 서명 뒤에 가릴 수 있는 필드(`dte sd-sign`) | 증명서 하나에 100,000개 |
| 동시 출현(`lotCooccurrence`) | 짝 750,000개, `--null-control`이면 250,000개. 짝이 나온 횟수의 합은 6,000,000번. 넘으면 `--root`나 기간으로 줄입니다. |

<a id="save"></a>
## 결과를 파일로 저장하기

**Windows PowerShell 5.1**(Windows에 기본으로 들어 있는 파란 창)에서는 `>`를 쓰지 마세요. `>`는 UTF-16으로 저장하므로 그 파일을 읽는 다음 명령이 `JSON — invalid UTF-8`, 종료 코드 1로 멈춥니다. 창을 열고 첫 줄을 한 번 실행한 뒤 `Out-File`로 저장하세요.

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
node scripts/epcis.cjs cbv validate --file kits/full/examples/epcis/r7.json --profile compatible --receipt | Out-File -Encoding utf8 receipt.json
node scripts/epcis.cjs contracts verifyReceipt --receipt receipt.json --file kits/full/examples/epcis/r7.json
```

첫 줄을 빼면 결과에 든 한글이 깨진 채 저장됩니다. 서명한 문서라면 글자가 바뀌어 서명도 맞지 않게 됩니다.

명령 프롬프트(cmd), macOS·Linux 셸, PowerShell 7.4 이상에서는 `>`로 저장합니다.

```sh
node scripts/epcis.cjs cbv validate --file kits/full/examples/epcis/r7.json --profile compatible --receipt > receipt.json
```

버전은 `$PSVersionTable.PSVersion`으로 확인합니다.
