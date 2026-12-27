# GS1 원본 파일로 따로 검사하기 (JSON Schema, SHACL)

**선택 사항입니다.** GS1이 EPCIS 2.0.1과 함께 [공개한 파일](https://ref.gs1.org/standards/epcis/2.0.1/artefacts)로 문서를 한 번 더 검사하는 파이썬 프로그램입니다. 이 플러그인의 판정을 다른 도구와 견줘 보고 싶을 때 씁니다. `validate`, `cbv validate`, `trace`는 이 프로그램을 쓰지 않습니다. 위반이 나오지 않아도 GS1 인증을 받은 것이 아닙니다.

**지금은 어떤 문서를 넣어도 종료 코드가 2입니다.** GS1의 SHACL 파일(문서가 지킬 규칙을 적은 파일)에 [W3C 규칙](https://www.w3.org/TR/shacl/#node-shapes)에 어긋난 정의가 21개 있어, 검사 엔진이 그 파일을 읽다가 멈추기 때문입니다. 원본을 고쳐서 검사하지 않고, 검사하지 못했다고 적습니다. 그러니 종료 코드가 아니라 [네 가지 결과](#read)를 읽으세요.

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
- 종료 코드 2는 검사를 다 하지 못했다는 뜻입니다. `jsonSchema`에서 위반을 찾았을 때도 2이므로 결과를 하나씩 보세요. 0(위반 없음)과 1(위반 있음)은 GS1이 고친 SHACL 파일을 내고 위 표가 그 파일로 바뀐 뒤에야 나올 수 있습니다.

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
## 다중 그래프 데이터셋 진단 (`--dataset`, v0.17.0)

`--dataset` 옵션과 반복 `--file`을 주면 [SHACL-DS (`arXiv:2505.09198`)](https://arxiv.org/abs/2505.09198) 패턴에 따라 각 EPCIS 문서를 별도 명명 그래프(`urn:epcis:dataset:graph:0`, `1`, …)로 취급해 그래프 간 참조·모순 규칙을 오프라인으로 점검합니다. 기존 단일 파일(`--local` + 단일 `--file`) 동작과 종료 코드는 변경하지 않습니다.

```sh
python scripts/verify-shacl.py --dataset --file partner-a.json --file partner-b.json
python scripts/verify-shacl.py --dataset --local gs1-reference --file partner-a.json --file partner-b.json
```

| 제약 코드 | 분류 | 뜻 |
|---|---|---|
| `CROSS_GRAPH_EVENT_CONFLICT` | 위반 (`exit 1`) | 같은 `eventID`가 서로 다른 명명 그래프에서 다른 본문으로 나타남 |
| `CROSS_GRAPH_MISSING_ORIGINAL` | 위반 (`exit 1`) | `errorDeclaration`이 가리키는 원 사건이 데이터셋 어느 그래프에도 없음 |
| `CROSS_GRAPH_DANGLING_CORRECTION` | 위반 (`exit 1`) | `correctiveEventIDs`가 가리키는 대체 사건이 데이터셋 어느 그래프에도 없음 |
| `CROSS_GRAPH_CONTEXT_DRIFT` | 위반 (`exit 1`) | 같은 확장 접두사(`ext`·`x_*`)가 그래프마다 다른 네임스페이스 URI에 연결됨 |
| `CROSS_GRAPH_RECEIPT_WITHOUT_SHIPMENT` | 권고 (`advisories`) | 수령 사건의 EPC에 대응하는 출하 사건이 데이터셋에 없음(위반 아님) |

`--local`을 생략하면 외부 Python 패키지 없이 데이터셋 교차 규칙만 실행하고(`perGraphOfficialShacl: "not_requested"`), `--local`을 함께 주면 그래프별 고정 GS1 진단과 데이터셋 진단을 함께 수행합니다. 통과는 GS1 인증이나 실물 이동 증명이 아닙니다.
