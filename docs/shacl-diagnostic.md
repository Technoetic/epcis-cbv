# GS1 원본 파일로 따로 검사하기 (JSON Schema, SHACL)

**선택 사항입니다.** GS1이 EPCIS 2.0.1과 함께 [공개한 파일](https://ref.gs1.org/standards/epcis/2.0.1/artefacts)로 문서를 한 번 더 검사하는 파이썬 프로그램입니다. 이 플러그인의 판정을 다른 도구와 견줘 보고 싶을 때 씁니다. `validate`, `cbv validate`, `trace`는 이 프로그램을 쓰지 않습니다. 위반이 나오지 않아도 GS1 인증을 받은 것이 아닙니다. 거래처마다 받은 파일이 서로 어긋나는지 보려면 [여러 문서를 함께 견주기](#shacl-ds)로 가세요. 그 검사에는 GS1의 파일이 필요 없습니다.

**`--local`로 하는 검사는 지금 어떤 문서를 넣어도 종료 코드가 2입니다.** GS1의 SHACL 파일(문서가 지킬 규칙을 적은 파일)에 [W3C 규칙](https://www.w3.org/TR/shacl/#node-shapes)에 어긋난 정의가 21개 있어, 검사 엔진이 그 파일을 읽다가 멈추기 때문입니다. 원본을 고쳐서 검사하지 않고, 검사하지 못했다고 적습니다. 그러니 종료 코드가 아니라 [네 가지 결과](#read)를 읽으세요.

## 실행하기

1. 다음 세 파일을 고치지 말고 한 폴더(예: `gs1-reference`)에 저장합니다. SHA-256이 다르면 종료 코드 2로 멈춥니다.

   | 파일 | SHA-256 |
   |---|---|
   | [epcis-json-schema.json](https://ref.gs1.org/standards/epcis/2.0.1/epcis-json-schema.json) | `0f46ff694efffd8d8ce840a33dfde84228add11b516b8b258f3200740ae210af` |
   | [epcis-context.jsonld](https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld) | `5056c65f991425b1d3a35e35edf4f7d0c7ff56cf688c2912b930f93494713737` |
   | [epcis-shacl.ttl](https://ref.gs1.org/standards/epcis/2.0.1/epcis-shacl.ttl) | `7db2547a7a55e7d6e6f19c0ad472d1f0987ef19f3d04a43b195bca55c0cc7f42` |

2. 파이썬 가상 환경을 만들어 켠 다음, 검사 엔진을 설치하고 실행합니다.

   ```sh
   python -m venv .venv-shacl
   # 가상 환경을 켠 뒤에 다음 두 줄을 실행합니다.
   python -m pip install "rdflib==7.1.4" "pyshacl==0.30.1" "jsonschema[format-nongpl]==4.26.0"
   python scripts/verify-shacl.py --local gs1-reference --file capture.json
   ```

실행하는 동안 아무것도 내려받거나 보내지 않습니다. `--file`에는 4 MiB 이하의 EPCIS 문서 하나를 줍니다. 같은 필드가 두 번 적힌 JSON은 거절합니다. `@context`에 위 표의 주소가 있으면 저장한 파일로 읽고, 문서에 직접 적은 정의도 읽습니다. 다른 주소나 `@import`가 있으면 열지 않고, 검사하지 못했다고 적습니다.

<a id="read"></a>

## 결과 읽기

| 결과 | 무엇을 보나 | 값의 뜻 |
|---|---|---|
| `jsonSchema` | GS1의 JSON Schema에 맞는지 | `no_violation`은 위반 없음, `violation`은 위반 있음입니다. `errorCount`에 건수가 있습니다. |
| `coverage` | 문서에 적힌 사건을 검사 엔진이 모두 찾았는지 | `count_match`는 수가 같다는 뜻입니다. `partial_or_mismatch`는 수가 다르고(같은 `eventID`가 두 번 있으면 하나로 셉니다), `zero_targets`는 하나도 찾지 못했습니다. `expansion_error`는 `@context`를 읽지 못한 것이고, `unknown`은 `EPCISDocument`가 아니거나 모르는 사건 유형이 있는 것입니다. |
| `officialShacl` | GS1의 SHACL 파일에 맞는지 | 지금은 늘 `shape_load_error`입니다. **검사하지 못했다는 뜻이며 통과가 아닙니다.** |
| `isolatedEventTime` | `ObjectEvent`의 `eventTime`이 규칙에 맞는지. SHACL 파일에서 이 규칙 하나만 그대로 떼어 검사합니다. | `no_violation`, `violation`, `not_evaluated`(검사하지 않음). `coverage`가 `count_match`이고 `ObjectEvent`가 있을 때만 검사합니다. |

- `count_match`는 개수가 같다는 뜻일 뿐, 사건마다 모든 규칙을 확인했다는 뜻이 아닙니다.
- `isolatedEventTime`에 위반이 없어도 다른 사건 유형이나 다른 필드가 맞는다는 뜻은 아닙니다.
- 종료 코드 2는 검사를 다 하지 못했다는 뜻입니다. `jsonSchema`에서 위반을 찾았을 때도 2이므로 결과를 하나씩 보세요. 이 검사에서 0(위반 없음)과 1(위반 있음)은 GS1이 고친 SHACL 파일을 내고 위 표가 그 파일로 바뀐 뒤에야 나올 수 있습니다.

## 시험한 경우

rdflib 7.1.4, pySHACL 0.30.1, jsonschema 4.26.0으로 만들어 낸 문서를 검사한 결과입니다. `officialShacl`은 모두 `shape_load_error`입니다.

| 문서 | `jsonSchema` | `coverage` | `isolatedEventTime` |
|---|---|---|---|
| 맞는 `ObjectEvent` 하나 | 위반 없음 | `count_match` | 위반 없음 |
| `eventTime`이 없음 | 위반 | `count_match` | 위반 1건 |
| `action`의 값이 틀림 | 위반 | `count_match` | 위반 없음 |
| `@context`에 틀린 주소를 직접 적음 | 위반 없음 | `zero_targets` | 검사하지 않음 |
| 같은 사건을 두 번 적음 | 비교하지 않음 | `partial_or_mismatch` | 검사하지 않음 |
| 표에 없는 `@context` 주소 | 비교하지 않음 | `expansion_error` | 검사하지 않음 |

CI는 `python scripts/verify-standards.py --download --examples`로 세 파일을 받아 SHA-256을 확인하고 이 경우들을 다시 시험합니다. 직접 하려면 환경 변수 `EPCIS_SHACL_REFERENCES`에 파일을 저장한 폴더를 적고 `python test/test_shacl_diagnostic.py`를 실행하세요. 다른 SHACL 엔진(Apache Jena 등)이나 실제 회사의 문서로는 시험하지 않았습니다.

<a id="shacl-ds"></a>
## 여러 문서를 함께 견주기 (`--dataset`)

거래처마다 받은 파일을 함께 주면 파일 하나만 봐서는 보이지 않는 어긋남을 찾습니다. 파이썬만 있으면 되고, GS1의 파일이나 검사 엔진은 필요 없습니다.

```sh
python scripts/verify-shacl.py --dataset --file kits/full/examples/epcis/r7.json --file kits/full/examples/epcis/r7-correction.json
```

이 두 예제는 어긋난 곳이 없어 0으로 끝납니다. `r7-correction.json`만 주면 취소한 원래 사건이 없으므로 `CROSS_GRAPH_MISSING_ORIGINAL`이 나오고 1로 끝납니다. 파일은 64개까지, 하나에 4 MiB까지 줍니다. 조회 결과 문서(`EPCISQueryDocument`)도 읽습니다.

`shaclDs`의 `violations`(위반)와 `advisories`(권고)에 다음 이름이 `constraint`로 나옵니다.

| `constraint` | 무슨 일인가 | 결과 |
|---|---|---|
| `CROSS_GRAPH_EVENT_CONFLICT` | 한 `eventID`의 내용이나 오류 선언이 서로 다릅니다. 한 파일 안에서 다른 것도 찾습니다. 적는 방법만 다른 것은 세지 않지만, 저장소가 더한 필드가 한쪽에만 있으면 내용이 다른 것입니다. 다른 필드의 이름은 `fields`에 있습니다. | 위반 |
| `CROSS_GRAPH_MISSING_ORIGINAL` | 오류 선언이 취소한 원래 사건이 어느 파일에도 없습니다. | 위반 |
| `CROSS_GRAPH_DANGLING_CORRECTION` | 오류 선언이 가리키는 대체 사건이 어느 파일에도 없습니다. | 위반 |
| `CROSS_GRAPH_CONTEXT_DRIFT` | 같은 접두사가 파일마다 다른 주소를 뜻합니다. 표준이 허용하는 일이지만, 문서를 하나로 합치기 전에 한쪽의 접두사를 바꾸세요. | 권고 |
| `CROSS_GRAPH_RECEIPT_WITHOUT_SHIPMENT` | 받은 물건(`receiving`)을 보낸 기록(`shipping`, `departing`, `consigning`)이 없습니다. 물건을 담은 상자의 출하와 로트로 적은 출하까지 찾아본 결과입니다. 보낸 쪽에 출하 사건을 요청하세요. | 권고 |

종료 코드는 위반이 없으면 0, 있으면 1, 점검하지 못한 것이 있으면 2입니다. 위반과 점검하지 못한 것이 함께 있어도 2이므로 두 목록을 모두 보세요. 점검하지 못한 이유는 `alerts`에 있습니다.

| `alerts`의 `reason` | 무슨 일인가 |
|---|---|
| `DOCUMENT_NOT_READ` | EPCIS 문서가 아니거나 사건 목록이 없습니다. |
| `NO_EVENTS` | 파일에 사건이 없습니다. |
| `CONTEXT_NOT_READ` | `@context`에 EPCIS 2.0의 주소가 없습니다. GS1의 주소를 더하세요. |
| `EVENT_NOT_READ` | 사건으로 읽을 수 없는 항목이 있거나, 물건, 업무 단계, 시각, 대체 사건의 번호(`correctiveEventIDs`)가 표준과 다른 모양입니다. 자리는 `path`에 있습니다. |
| `IDENTIFIER_PREFIX_FROM_OTHER_DOCUMENT` | 이 파일이 선언하지 않은 접두사를 다른 파일이 선언했습니다. 그 접두사의 주소가 하나뿐이면 그 주소로 읽고 비교했습니다. 파일마다 접두사를 선언하세요. |
| `IDENTIFIER_PREFIX_NOT_READ`, `UNDECLARED_PREFIX` | 번호나 회사가 정한 필드의 접두사를 다른 `@context` 주소가 정했을 수 있습니다. 이 도구는 주소를 내려받지 않으므로 적힌 글자 그대로 비교했습니다. 접두사를 파일에 선언하세요. |
| `NO_EVENT_ID` | 번호(`eventID`)가 있는 사건이 하나도 없어, 같은 사건이 두 번 있는지 볼 수 없습니다. |

`notices`는 참고 사항입니다. `ONE_DOCUMENT`는 문서를 하나만 준 것, `SAME_DOCUMENT_TWICE`는 내용이 같은 파일이 둘인 것, `NO_EVENT_IN_TWO_DOCUMENTS`는 두 문서에 함께 있는 사건이 없는 것입니다. `EVENT_WITHOUT_ID`는 번호가 없어 견주지 못한 사건이 있다는 뜻입니다. `RECEIPT_AT_ANOTHER_LEVEL`은 받은 쪽은 시리얼로, 보낸 쪽은 로트나 품목으로 적었다는(또는 그 반대라는) 뜻입니다.

`--local gs1-reference`를 함께 주면 파일마다 위의 검사도 합니다. 지금은 GS1의 SHACL 파일을 읽지 못하므로 이때의 종료 코드는 2입니다.

`ex:1`처럼 접두사로 적은 번호를 어느 파일도 선언하지 않았고 다른 `@context` 주소도 없으면, 다른 파일의 전체 주소와 같은 사건인지 이 검사로는 알 수 없고 알리지도 않습니다. 두 파일을 함께 `validate`에 넣으면 `IDENTIFIER_PREFIX_NOT_READ`로 묻습니다.

다섯 규칙은 여러 그래프를 함께 검사하자는 제안인 [SHACL-DS](https://arxiv.org/abs/2505.09198)의 생각을 따라 파이썬으로 썼습니다. SHACL-DS 엔진을 돌리는 것은 아닙니다. 위반이 없어도 GS1 인증이나 물건이 실제로 움직였다는 증명은 아닙니다.
