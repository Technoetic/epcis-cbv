# GS1 JSON Schema / SHACL 독립 진단 (선택 사항)

GS1 EPCIS 2.0.1 [공식 artefacts](https://ref.gs1.org/standards/epcis/2.0.1/artefacts)의 원본 JSON Schema, JSON-LD context 및 SHACL Turtle을 별도의 검사 도구로 비교한다. **제품 검증·출하 판정·제조 현장 적합성 또는 GS1 공식 인증이 아니다.** 기존 EPCIS 검사, PostgreSQL, CLI 처리 정책 및 배포 요구사항에는 변화가 없다.

## 재현 방법

Python 가상환경에 테스트 전용 엔진을 설치한다. 다음 세 파일은 공식 사이트에서 받은 원본 그대로 별도 디렉터리(예: `gs1-reference`)에 저장한다. 파일을 자의적으로 수정하거나 SHACL 오류를 고쳐서 검사하지 않는다.

| 파일 | SHA-256 |
|---|---|
| [epcis-json-schema.json](https://ref.gs1.org/standards/epcis/2.0.1/epcis-json-schema.json) | `0f46ff694efffd8d8ce840a33dfde84228add11b516b8b258f3200740ae210af` |
| [epcis-context.jsonld](https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld) | `5056c65f991425b1d3a35e35edf4f7d0c7ff56cf688c2912b930f93494713737` |
| [epcis-shacl.ttl](https://ref.gs1.org/standards/epcis/2.0.1/epcis-shacl.ttl) | `7db2547a7a55e7d6e6f19c0ad472d1f0987ef19f3d04a43b195bca55c0cc7f42` |

```sh
python -m venv .venv-shacl
# Activate the virtual environment before running the commands below.
python -m pip install "rdflib==7.1.4" "pyshacl==0.30.1" "jsonschema[format-nongpl]==4.26.0"
python scripts/verify-shacl.py --local gs1-reference --file capture.json
# POSIX shell example: optional exact-artifact controls.
EPCIS_SHACL_REFERENCES=gs1-reference python test/test_shacl_diagnostic.py
```

검사 과정에는 다운로드/외부 API/입력 전송이 없다. 파일 해시가 맞지 않거나 표준 URI/date-time JSON Schema 검사기가 없으면 종료 코드 2로 중단한다. JSON-LD 확장 시 위의 정확한 context URI만 로컬 원본으로 치환한다. 인라인 context는 해석하지만 다른 외부 context, 상대 경로 context, JSON-LD `@import`는 자동 접근하지 않고 미평가로 분류한다. 별도 버전 context URI의 동등성도 추정하지 않는다.

## 결과 읽기

- `jsonSchema`: 원본 JSON Schema의 위반 유무 및 오류 수. 이 판정은 SHACL 및 기존 로컬 검사의 판정을 대체하지 않는다.
- `coverage`: 입력 capture EPCISDocument와 5개 event type별 선언 수, RDF에서 실제 일치한 고유 typed node 수. `count_match`는 수량 일치일 뿐 동일 사건·링크·모든 제약의 평가 또는 완전성을 입증하지 않는다. 반복 ID가 단일 RDF node로 합쳐지는 경우 `partial_or_mismatch`; 외부 context 등 확장 불가 시 `expansion_error`; 대상 0개는 `zero_targets`; EPCIS capture 형식 밖의 입력은 `unknown`으로 처리한다. 대상 0개나 수량 불일치는 성공이 아니다.
- `officialShacl`: 원본 Turtle의 `sh:NodeShape`이면서 `sh:path`가 있는 21개를 먼저 보고한다. [W3C SHACL Node Shapes](https://www.w3.org/TR/shacl/#node-shapes) 규칙상 허용되지 않는다. pySHACL 0.30.1은 정상 합성 capture에도 `ShapeLoadError`를 반환한다. 이 원본은 `shape_load_error`이며, 엔진이 오류를 무시하거나 대상이 없더라도 통과로 기록하지 않는다.
- `isolatedEventTime`: 원본 `epcis:EventTimeShape`의 PropertyShape 트리플만 별도의 새 그래프에 그대로 복사하여 로컬 wrapper로 ObjectEvent를 대상으로 평가한다. 이는 명시적으로 제한된 진단으로 원본 전체의 수정/재평가가 아니다. 실제 focus node 수와 validation result 수를 보고하고, coverage 수량 일치 및 ObjectEvent가 있어야 실행한다. 다른 event type 또는 다른 필드의 SHACL 적합성을 뜻하지 않는다.

종료 코드 2는 도구/입력 오류, coverage 미확인 또는 원본 SHACL 평가 불가를 의미한다. JSON Schema나 제한 진단 위반이 동시에 있어도 종료 코드 2이며 세부 결과를 JSON에서 확인할 수 있다. 향후 검토된 원본에서 모든 평가가 가능할 때 1은 위반, 0은 위반 없음이다. 지금의 pin에서 정상 문서도 전체 진단 종료 코드 2가 정상적인 *차단 결과*이다.

## 합성 대조군 (rdflib 7.1.4, pySHACL 0.30.1, jsonschema 4.26.0)

| 사례 | JSON Schema | target coverage | 원본 SHACL | 분리 EventTime |
|---|---|---|---|---|
| 정상 ObjectEvent | 위반 없음 | 문서 1, 사건 1 | shape load error | 위반 없음, focus 1 |
| eventTime 누락 | 위반 | 문서 1, 사건 1 | shape load error | 위반 1, focus 1 |
| 잘못된 인라인 context | 위반 없음 | 대상 0 | shape load error (엔진 미실행) | 미평가 |
| 잘못된 action | 위반 | 문서 1, 사건 1 | shape load error | 위반 없음, focus 1 |
| 동일 ID의 반복 사건 | 별도 판정 | 선언 2, RDF 사건 1 | shape load error | 미평가 |
| pin 밖의 context | 별도 판정 | 확장 불가 | shape load error (엔진 미실행) | 미평가 |

테스트는 위 대조군과 digest 변경, 외부 context/import 거부를 검증한다. 독립적인 Apache Jena 결과는 이번 진단에서 확인하지 않았다. 실제 생산 문서/현장 인수검사는 별도이며, GS1 artefact의 새로운 판본이 나오면 pin과 알려진 결함을 별도 검토 후 갱신한다.

기존 CI의 `verify-standards.py --download --examples` 단계도 원본 세 파일의 SHA-256을 확인하고 이 대조군을 실행합니다. 공식 전체 SHACL이 실패한 사실을 검증하는 것이지 전체 스키마 통과를 주장하지 않습니다. `--file`은 4 MiB 이하 일반 파일만 읽으며 중복 JSON 키와 비정상 숫자를 거절합니다.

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
