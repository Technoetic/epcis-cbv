# 외부 자료 고지 · Third-party notices

이 저장소의 코드와 문서는 [MIT 라이선스](LICENSE)입니다. 아래는 밖에서 가져온 자료입니다. **MIT 조건은 이 자료에 적용되지 않습니다.** 조건은 원본에 적힌 그대로 옮겼고, 확인하지 못한 것은 확인하지 못했다고 적었습니다. 실행에 필요한 외부 패키지는 없습니다. 생각이나 설계만 참고한 자료는 [개발 근거](docs/references.md)에 있습니다.

## 저장소에 들어 있는 자료

| 자료 | 있는 곳 | 가져온 것 | 원본이 밝힌 조건 |
|---|---|---|---|
| [QUDT Units](https://github.com/qudt/qudt-public-repo/blob/843d71a798ea18b13fbee69ce8d47da8363b6c8c/src/main/rdf/vocab/unit/VOCAB_QUDT-UNITS-ALL.ttl), QUDT.org | [unit-table.json](kits/full/epcis/cbv/unit-table.json), [unit-conversions.json](kits/full/epcis/cbv/unit-conversions.json) | 단위 코드의 차원 벡터, 환산 계수, 단위 이름. 필요한 것만 골라 CBV 측정 유형별로 다시 묶었습니다. | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), [제공자 고지](https://github.com/qudt/qudt-public-repo/blob/843d71a798ea18b13fbee69ce8d47da8363b6c8c/LICENSING.md) |
| [UN/CEFACT Recommendation 20](https://service.unece.org/trade/uncefact/vocabulary/rec20/), [UnitUnity에 보관된 2022-02-01 사본](https://github.com/mgh128/UnitUnity/blob/63d7988bc6bb5ad6734680f5bda560865769929b/rec20.jsonld) | 위의 두 파일 | 단위 코드와, 폐기(`D`)·삭제 예정(`X`) 코드 목록 | 이 저장소는 재사용 조건을 확인하지 못했습니다. 코드와 상태라는 사실만 쓰고, 설명 문장은 옮기지 않았습니다. |
| [GS1 CBV 2.0.0](https://ref.gs1.org/standards/cbv/2.0.0/)과 [EPCIS 2.0.1](https://ref.gs1.org/standards/epcis/2.0.1/), GS1 AISBL | [terms.json](kits/full/epcis/cbv/terms.json), `kits/full/epcis/`의 검사 코드 | 어휘 이름, 필드 이름, 식별자 문법. 한국어 설명은 이 프로젝트가 따로 썼습니다. | 표준 문서는 © GS1 AISBL입니다. GS1은 표준을 보증 없이 있는 그대로 제공하며, 구현에 필요한 특허 권리는 각자 확인하라고 안내합니다([GS1 IP Policy](https://www.gs1.org/standards/ip)). 표준 본문은 싣지 않았고 이름만 씁니다. |
| [GS1 Barcode Syntax Engine](https://github.com/gs1/gs1-syntax-engine/blob/557b967ff464bfbd602f2eff5fc945bff4a363d9/src/c-lib/syntax/lint_cset82.c)의 CSET 82 | [03_functions.sql](kits/full/sql/03_functions.sql) | 식별자에 쓸 수 있는 문자 82개의 목록 | 이 저장소는 원본의 라이선스를 확인하지 못했습니다. 문자 목록만 쓰고 코드는 가져오지 않았습니다. |
| [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) (JCS), © 2020 IETF Trust | [v140.test.cjs](test/v140.test.cjs), `test/vectors/rfc8785.json` | 숫자 표기와 키 정렬의 시험 값 | [IETF Trust 조항](https://trustee.ietf.org/license-info) |
| [openepcis-epc-digitallink-translator](https://github.com/openepcis/openepcis-epc-digitallink-translator) | [v060.test.cjs](test/v060.test.cjs) | EPC URN과 Digital Link의 짝 16종(시험 값) | 이 저장소는 원본의 라이선스를 확인하지 못했습니다. 식별자 값만 쓰고 코드는 가져오지 않았습니다. |
| [epcis-event-hash-generator](https://github.com/RalphTro/epcis-event-hash-generator) | `test/vectors/event-hash/`, [epcis-hashes.json](test/epcis-hashes.json) | `event-hash/`에는 이 구현의 예제 문서와 공개된 기대 해시, 이 구현으로 계산한 해시가 있습니다. `epcis-hashes.json`은 우리 예제를 이 구현으로 계산한 값입니다. | MIT, [아래 전문](#epcis-event-hash-generator-mit) |
| [W3C Data Integrity EdDSA Cryptosuites](https://www.w3.org/TR/2025/REC-vc-di-eddsa-20250515/), © World Wide Web Consortium | `test/vectors/w3c-eddsa-jcs-2022.json` | 부록 B.3의 서명 시험 값. 공개된 예제 키가 들어 있고, 아무것도 보호하지 않는 키입니다. | [W3C Software and Document License](https://www.w3.org/copyright/software-license-2023/) |
| [RFC 9162](https://www.rfc-editor.org/rfc/rfc9162)와 Certificate Transparency 프로젝트의 머클 트리 시험 | `test/vectors/merkle-rfc9162.json` | 값은 RFC 본문을 보고 따로 쓴 스크립트로 계산했습니다. 프로젝트의 트리 머리 해시 8개는 그 스크립트가 맞는지 대조하는 데 씁니다. | RFC는 [IETF Trust 조항](https://trustee.ietf.org/license-info). 시험 값의 재사용 조건은 확인하지 못했습니다. 해시 값만 쓰고 코드는 가져오지 않았습니다. |

`test/vectors/`의 파일마다 출처와 만든 방법은 그 폴더의 `README.md`에 있습니다.

GS1, EPCIS는 GS1 AISBL의 표준과 상표입니다. 이 프로젝트는 GS1이 만들거나 인증한 것이 아닙니다.

## 내려받아 대조만 하고 싣지 않는 자료

`scripts/verify-standards.py --download`와 `scripts/verify-unit-table.py --download`는 GS1의 스키마·컨텍스트·예제, QUDT와 Rec 20 원본을 임시로 내려받아 해시와 내용을 비교합니다. 이 파일들은 저장소와 릴리스에 들어 있지 않습니다. 확장 검증에 쓰는 Python 도구는 [requirements.txt](test/requirements.txt)에 있고, 설치한 도구에는 각자의 라이선스가 적용됩니다.

## epcis-event-hash-generator (MIT)

원본 저장소의 `LICENSE` 파일 전문입니다. 같은 저장소의 `README.md`는 저작권자를 "2020-2025, Ralph Tröger and Sebastian Schmittner"로 적습니다.

```text
MIT License

Copyright (c) 2019 RalphTro

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
