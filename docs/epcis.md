# EPCIS 2.0 수집과 출하 이력 재현

EPCIS & CBV의 설치 ID와 대표 명령은 `epcis`입니다. 이전 버전 사용자는 [전환 안내](rename.md)를 확인하세요. 일반 수집은 외부 식별자를 그대로 보존합니다. MES의 자재와 연결할 변환 사건만 골라 내부 UUID를 매핑할 수 있습니다.

- [CBV 사전, 어휘 검사, 명시적 표기 변환과 당사자 대조](cbv.md)
- [결과와 종료 코드 읽는 법](results.md) · [서명, 투명성 로그, 식별자 가리기](signing.md)
- [오프라인 실습](#demo)
- [Full 설치와 업그레이드](#upgrade)
- [PostgreSQL 수집과 조회](#postgres)
- [로컬 HTTP 실습](#http)
- [사건별 규칙](#profile)
- [식별자 변환, 시점 재구성, 봉투, 선택 기능](#v060)
- [검증한 범위와 운영 전 확인 사항](#scope)

<a id="demo"></a>

## 1. R7로 만든 두 제품의 행선지

저장소 루트에서 Node.js 22.16 이상으로 실행합니다. 설치한 플러그인이라면 `scripts/epcis.cjs` 앞에 플러그인 루트의 절대 경로를 붙입니다. 프로젝트에 복사한 Full 키트에서는 `node epcis/cli.cjs demo`처럼 실행합니다.

```sh
node scripts/epcis.cjs demo
node scripts/epcis.cjs demo --out r7.html
```

첫 명령은 JSON을 출력합니다. 둘째 명령은 새 파일에만 쓰며, 내장 합성 예제로 만든 독립 HTML을 저장합니다. 브라우저로 열어 **기준 이력**, **해체 기록 지연**, **출하 도크 정정**을 비교합니다. 외부 서버와 통신하지 않습니다.

| 한국 시각 | 기록 | 추적 결과 |
|---|---|---|
| 13:00 | 원료 R7 2 kg 투입, A·B 산출 | 두 시리얼 모두 영향 후보입니다. 개별 투입량은 알 수 없습니다. |
| 13:05 ~ 13:10 | 팔레트 P 등록, A·B 포장 | P의 확인된 구성은 A와 B입니다. |
| 13:20 ~ 13:25 | B만 꺼낸 뒤 검사 | P에 A만 남고 B에 `non_conformant`가 설정됩니다. |
| 14:30 | P 스캔 후 출하 | 직접 읽은 식별자는 P입니다. A의 출하는 포장 관계에서 추론합니다. |
| 17:00 ~ 17:10 | P 수령 후 A 해체 | 최종 잔량 0개와 출하 당시 1개를 구분합니다. |

**직접 실행할 명령**은 다음과 같습니다. 파일을 여러 개 줄 때는 `--file`을 반복합니다.

```sh
node scripts/epcis.cjs validate --file kits/full/examples/epcis/r7.json
node scripts/epcis.cjs query --file kits/full/examples/epcis/r7.json --where kits/full/examples/epcis/r7-query.json
node scripts/epcis.cjs trace --file kits/full/examples/epcis/r7.json --file kits/full/examples/epcis/r7-correction.json --root https://id.gs1.org/01/09520123456795/10/R7
node scripts/epcis.cjs hash --file kits/full/examples/epcis/r7.json --index 5
node scripts/epcis.cjs validate --file kits/full/examples/epcis/links.json --target 1.2  # 종료 코드 2
```

마지막 명령은 `AssociationEvent` 두 건에서 1.2 전송 시 의미가 손실될 수 있음을 알리고 종료 코드 2를 반환합니다. 변환 파일은 생성하지 않습니다. 수집 문서별로 `sensorElementList`, `persistentDisposition`, `certificationInfo`도 검사합니다. 경고가 없어도 1.2와의 완전한 호환성을 뜻하지 않습니다.

<a id="read-trace"></a>
### 결과를 읽는 법

숫자보다 `reviewRequired`, `alerts`, `observed`를 먼저 확인합니다. **경고와 함께 나온 0은 "없음"이 아닙니다.** 이유별 설명과 종료 코드는 [결과 읽는 법](results.md)에 있습니다.

| 필드 | 뜻 |
|---|---|
| `counts` | 만든 것, 나간 것, 도착한 것의 수입니다. 일련번호가 있는 제품은 `produced`, `shipped`, `received`에, 수량으로만 적은 로트는 `producedLots`, `shippedLots`, `receivedLots`에 셉니다. 찾은 대상 자신이 나갔거나 도착했으면 그것도 셉니다. |
| `lots` | 로트마다 만든 수량, 나간 수량, 도착한 수량입니다. 용기에 든 것은 그 용기를 여러 번 스캔해도 한 번 세고, 한 기록에 용기와 그 안의 수량을 함께 적어도 한 번 셉니다. 꺼내서 다시 포장해 보내면 나갈 때마다 셉니다. 수량을 알 수 없으면 `unknownQuantity`가 `true`이고, 찾은 대상 자신이면 `isRoot`가 `true`입니다. `notLeft`는 만든 것 중 나가지도 쓰이지도 폐기되지도 않은 수량입니다. 문서로 알 수 없으면 `null`이고, 사 온 원료의 재고는 계산하지 않으므로 늘 `null`입니다([세는 법](#lot-rest)). |
| `notLeft` | 만들었지만 나간 기록이 없는 대상입니다. 이미 다음 공정에 쓴 것은 `used`에, 폐기했거나 번호를 없앤 것은 `ended`에 따로 셉니다. 매장 판매처럼 출하가 아닌 방법으로 나간 것은 `notices`의 `LEFT_BY_OTHER_STEP`에 있습니다. 마지막으로 본 장소는 `NOT_SEEN_LEAVING`의 `lastSeen`에 있습니다. |
| `steps` | 대상 제품이 거친 업무 단계별 개수입니다. |
| `shipments[].destinationList`, `shipments[].bizTransactionList` | 누구에게, 어느 주문으로 나갔는지 그 출하 사건에 적힌 그대로입니다. 사건에 없으면 이 필드도 없습니다. 도착한 곳은 `receipts[].readPoint`에 있습니다. |
| `shipments[].direct` | 대상 중 직접 스캔한 것입니다. |
| `shipments[].inferred` | 포장 기록으로 추론한 것입니다. 담겨 있던 용기와 근거 사건 ID가 함께 나옵니다. 팔레트 P와 그 안의 제품 A를 두 개로 세지 않습니다. |
| `contributingInputs` | `--root`에 제품을 줬을 때 거슬러 올라간 원료입니다. |
| `transformations[].balance` | 투입과 산출이 같은 단위의 수량으로만 적혀 있을 때 두 합계를 비교합니다. |

- **나간 것으로 세는 업무 단계**는 `shipping`, `departing`, `consigning`이고 **도착한 것**은 `receiving`, `arriving`, `accepting`입니다. 한 제품에 `departing`과 `shipping`이 모두 있어도 한 번만 셉니다. 상차(`loading`)나 출하 대기(`staging_outbound`)까지만 있으면 나간 것으로 세지 않고 `PREPARED_NOT_SHIPPED`로 알립니다.
- 용기를 통째로 투입하면 안에 있던 것이 모두 투입된 것으로 봅니다(`transformations[].contents`).
- `trace` 명령에 `--at 2026-12-16T13:10:00+09:00`을 추가하면 그 시각까지의 포장 상태를 봅니다. 이 시각은 발생 기준입니다. 뒤늦게 받은 정정도 적용하므로 과거에 담당자가 알고 있던 정보와는 차이가 있을 수 있습니다.
- 파일 검사와 추적에는 관련 이력을 함께 제공합니다. 원료만 골라낸 조회 결과에는 포장·해체 기록이 빠져 있습니다. `validate`는 별도 정정 문서에 원본이 없을 때 `absentOriginals`에 알립니다. 대체 사건이 빠지면 `trace`와 `query --effective`는 중단합니다.
- 나간 기록이 0건이어도 안전하다고 단정하지 마세요. 생산·출하 원장과 대조합니다.

<a id="lot-rest"></a>
**로트의 남은 수량(`lots`의 `notLeft`)을 세는 법.** 수량으로만 적은 로트는 어느 물건이 움직였는지 알 수 없어서 아래처럼 읽습니다. 두 가지로 읽을 수 있으면 둘 다 세어 보고, 답이 같을 때만 수를 냅니다. 다르면 `null`입니다.

- 만든 수량은 생산 공정(`TransformationEvent`)의 산출물로 셉니다. 그 로트의 생산 공정 기록이 없을 때만 `ObjectEvent`의 `ADD`를 셉니다. 한 로트를 두 종류의 기록에 나눠 적었고 서로 다른 물건이면, 만든 수량과 남은 수량이 실제보다 적게 나옵니다. 나간 양이 생산 공정에 적은 양을 넘기 전에는 알리지 않습니다.
- 돌아온 것이 있으면 그것부터 쓴 것으로 셉니다.
- 공정 기록 하나에 용기와 로트 수량을 함께 적었고 그 수량이 용기에 든 만큼이면 같은 물건으로 보고 한 번만 뺍니다. 다르면 용기에서 일부만 쓴 것인지 다른 곳에 있던 것도 쓴 것인지 알 수 없으므로 `LOT_AMOUNT_UNCERTAIN`으로 묻고 `null`입니다. 로트가 둘 이상 든 용기를 투입하면서 한 로트의 수량만 적었을 때도, 적지 않은 로트를 썼는지 묻습니다. **늘 같은 뜻으로 적는다면 [`--input-amount`로 알려 주세요](#input-amount).** 그러면 묻지 않고 셉니다.
- **용기 번호 옆에 함께 쓴 낱개의 수량만 적는다면 `--input-amount extra`를 주세요.** 주지 않으면 묻고 `null`입니다. 낱개의 수량이 용기에 든 것과 똑같으면 같은 물건으로 보아 낱개를 빼지 않습니다. 그러면 남은 수량이 실제보다 많이 나오고 `LOT_NAMED_WITH_ITS_CONTAINER`로 참고만 알립니다. 용기와 낱개를 서로 다른 공정 기록에 적으면 옵션 없이도 맞게 셉니다. 이때 두 기록에 같은 `transformationID`를 적으면 한 공정으로 읽어서, 같은 수량일 때 묻습니다.
- 드럼 하나를 여러 공정에 넣으면서 용기 번호만 적었으면, 마지막으로 넣을 때 들어 있던 만큼을 한 번 쓴 것으로 봅니다. 쓴 용기를 다시 채웠으면 새로 담은 만큼만 더합니다. 용기 번호와 저마다 쓴 양을 함께 적으면 나머지가 아직 들어 있는지 알 수 없어서 묻습니다. `--input-amount total`을 주면 묻지 않고 셉니다.
- **용기에서 일부만 쓸 때는 그만큼 꺼냈다는 해체 기록(`unpacking`, `DELETE`)을 먼저 남기고, 공정 기록에는 용기 번호 없이 수량만 적으세요.** 공정 기록에 용기 번호와 쓴 양을 함께 적어 왔다면 `--input-amount total`을 줘도 됩니다. 꺼낸 기록 없이 수량만 적으면 어느 용기에서 꺼냈는지 알 수 없습니다. 나중에 그 용기를 통째로 투입하면 이미 쓴 양이 한 번 더 빠지고, 알리지 않습니다.
- 수리나 검사처럼 넣은 로트가 다시 나오는 공정은 쓴 것으로 세지 않고, 넣은 것보다 적게 나온 만큼만 뺍니다. 그 물건이 용기에 담긴 채 나왔는지 따로 나왔는지는 기록으로 알 수 없으므로, 그 용기에 다른 것을 더 담아 쓰거나 보내면 묻습니다. 다음 공정 기록에 용기에 든 수량을 함께 적으면 묻지 않습니다. 단, `--input-amount extra`를 주면 그 수량을 한 번 더 뺍니다. 수리하다 줄었으면 수량을 함께 적어도 물으므로, 꺼낸 기록과 다시 담은 기록을 남기거나 용기 번호 없이 수량만 적으세요. **산출물에도 로트와 수량을 적으세요.** 용기 번호만 적으면 안에 든 것을 쓴 것으로 셉니다. 고객에게서 돌아온 것을 수리하다 줄었으면 나가지 않은 것에서 빼므로 남은 수량이 그만큼 적게 나오고, 알리지 않습니다.
- 투입한 제품 안에 같은 로트의 부품이 들어 있고 따로 적은 수량이 그것과 같으면 같은 부품인지 묻습니다. 다르면 따로 쓴 부품으로 봅니다. 0으로 시작하는 GTIN은 제품으로 읽으므로, 카톤에 그런 번호를 붙였다면 이 규칙을 따릅니다. 그런 카톤에서 일부만 썼으면 남은 수량이 실제보다 적게 나오고, 알리지 않습니다.
- 생산 기록의 산출물에 SSCC나 GRAI를 붙인 용기와 로트를 함께 적었어도, 포장 기록이 없으면 그 용기에 무엇이 담겼는지 알 수 없습니다. 그 용기나 그것을 실은 팔레트를 번호만 적어 쓰거나 보내거나 팔거나 폐기하면 묻습니다. **생산한 뒤 포장 기록(`packing`, `ADD`)을 남기거나, 용기를 옮기는 기록에 수량을 함께 적으세요.** `--input-amount extra`를 준다면 포장 기록이 있어야 합니다. 다른 용기에 담거나, 쓰거나, 내보낸 수량으로 그 로트가 모두 설명되면 그 용기에 들었을 것이 없으므로 묻지 않습니다. 단, 다른 용기에 담은 뒤에 수량만 적어 쓰거나 내보냈으면 그 용기에서 꺼낸 것일 수도 있어서 묻습니다. 한 로트를 두 곳에서 생산했을 때도 묻습니다.
- 그런 용기를 팔레트에 실으면서 함께 나온 수량을 똑같이 적었으면 용기에 든 것과 같은 물건으로 봅니다. 따로 실은 낱개였다면 남은 수량이 실제보다 많이 나오고, 알리지 않습니다. 수량이 다르거나 용기를 팔레트에서 내린 뒤에 보내면 묻습니다.
- 그런 용기에 무엇이든 더 담은 포장 기록이 있으면 묻지 않고, 그 기록에 적은 것만 들어 있었다고 봅니다. 생산할 때 담긴 것도 들어 있었다면 남은 수량이 실제보다 많이 나오고 알리지 않으므로, 처음 담긴 것부터 포장 기록에 적으세요.
- GTIN에 일련번호를 붙인 카톤이나 회사가 이름 붙인 용기는 로트와 함께 나왔어도 묻지 않습니다. 포장 기록이 없으면 그 안에 든 것을 빼지 않고, 알리지도 않습니다.
- **폐기 기록은 `action`을 `DELETE`로 하고 로트와 수량을 함께 적으세요.** 로트가 든 용기를 번호만 적어 폐기하면 그 안의 것도 버렸는지 알 수 없습니다. 버렸다고 세어도 남은 수량이 같으면(이미 내보냈거나 다 쓴 용기) 그 수를 냅니다. 다른 기록으로 보아 비어 있던 용기를 폐기했을 때도 그렇습니다. 남은 로트가 모두 다른 용기 하나에 담겼거나, 그 안의 것까지 있어야 쓸 수 있는 양을 나중에 썼을 때입니다. 그 전에 로트의 일부가 다른 용기에 담긴 채 나갔거나 팔렸거나 폐기됐으면 그래도 물을 수 있습니다. 나머지는 `LOT_AMOUNT_UNCERTAIN`으로 묻고 `null`입니다. 꺼낸 기록 없이 수량만 적어 다 쓴 빈 용기를 폐기했을 때도 그렇습니다. 꺼낸 기록(`unpacking`)을 남기면 묻지 않습니다. 용기와 내용물을 두 기록으로 나누어 폐기해도 물으므로 한 기록에 함께 적으세요. 팔레트에 실린 상자를 로트와 수량까지 적어 폐기하면 안에 든 것은 그 팔레트와 함께 나가지 않은 것으로 셉니다. 상자에 든 것보다 적게 적었으면 그 팔레트를 쓰거나 보낼 때 묻습니다. 용기 번호만 적은 `decommissioning`과 `OBSERVE`로 적은 폐기는 빼지 않고 알리지도 않습니다. 그러면 남은 수량이 실제보다 많이 나옵니다. `decommissioning`에 로트와 수량을 함께 적으면 폐기처럼 뺍니다.
- 번호를 적어 내보낸 용기는 돌아온 기록이 없으면 나가 있는 것으로 봅니다. 그 용기나 그것을 실었던 팔레트를 공정에 적어도 다시 빼지 않고, 내보낸 뒤에 더 담은 만큼만 뺍니다. 그런 팔레트 옆에, 먼저 나간 상자에 든 것까지 합친 수량을 적었으면 묻습니다. 팔레트의 기록을 옮겨 적은 것인지, 그만큼을 다른 데서 가져다 더 쓴 것인지 알 수 없기 때문입니다. 그런 팔레트를 수리하거나 검사했을 때, 그 용기가 고객에게 도착한 뒤에 팔레트를 보냈을 때, 출하 기록 없이 판매 기록만 있는 용기나 그 팔레트를 공정에 적었을 때는 한 번 더 빼고 알리지 않습니다. 상자를 팔레트에서 내렸다는 기록을 남기면 맞게 셉니다.
- 다른 회사가 폐기하거나 팔거나 다시 보낸 것은 도착 기록이 없어도 보낸 수량에서 뺍니다. 자기 회사의 다른 장소에서 일어났고 도착 기록이 없으면 보낸 것일 수도 있고 남은 것일 수도 있습니다.
- 보낸 기록 없이 도착만 적힌 것은 다른 장소에 있던 것이 온 것으로 봅니다.
- 한 장소가 같은 수량을 `arriving`, `receiving`, `accepting`에 이어서 적으면 한 번 도착한 것입니다.
- 생산한 것을 창고에 넣으면서 `receiving`으로 적은 것은 반품이 아닙니다. 만든 곳에서 포장했고 나간 기록이 없는 팔레트는 이것으로 정해집니다. 수량만 적었으면, 나가 있는 것보다 많이 도착한 기록이 하나라도 있을 때 그 공장이 창고 입고도 적는다고 봅니다. 그런 공장에서는 어떤 도착이 입고인지 반품인지 알 수 없을 때가 있습니다. 창고 입고를 `storing`으로 적으면 헷갈리지 않습니다.

<a id="input-amount"></a>
**용기 번호 옆에 적은 수량의 뜻(`--input-amount`).** 공정 기록에 용기 번호와 로트 수량을 함께 적으면 두 가지로 읽을 수 있고, 어느 쪽인지는 적은 사람만 압니다. `trace`에 아래 옵션을 주면 그 뜻으로 읽습니다. **모든 공정 기록을 한 가지 뜻으로 적었을 때만 쓰세요.** 두 뜻이 섞인 이력에 주면 틀린 수를 내면서 알리지 않습니다.

| 우리 기록에서 수량의 뜻 | 옵션 | 40개가 든 상자 번호 옆에 15개라고 적었다면 |
|---|---|---|
| 용기에 든 것은 모두 썼고, 적은 수량은 그 밖에 함께 쓴 낱개입니다. | `--input-amount extra` | 55개를 썼습니다. |
| 적은 수량이 쓴 것의 전부입니다. | `--input-amount total` | 15개를 썼고 25개는 상자에 남았습니다. 60개라고 적었다면 상자의 40개와 낱개 20개를 썼습니다. |

- 결과의 `inputAmount`에 어떤 뜻으로 읽었는지 나옵니다. `contracts statusBasis`에도 같은 옵션이 있습니다.
- 공정 기록(`TransformationEvent`)에만 적용합니다. 출하, 판매, 폐기 기록은 옵션이 없을 때와 똑같이 읽습니다.
- 용기 번호만 적은 기록은 두 옵션 모두 용기를 통째로 쓴 것으로 봅니다.
- **`extra`는 수리나 검사 기록에도 적용합니다.** 투입에 용기 번호와 그 안에 든 수량을 함께 적은 수리·검사 기록이 있으면 그 수량을 용기 밖에서 더 넣은 것으로 읽어서, 남은 수량이 그만큼 적게 나오고 알리지 않습니다. 그런 이력에는 `extra`를 주지 마세요. 쓰려면 수리·검사 기록의 투입에는 용기 번호만 적고, 산출물에 용기 번호와 로트, 수량을 적으세요.
- `total`에서는 로트가 둘 이상 든 용기에서 수량을 적지 않은 로트를 쓰지 않은 것으로 봅니다. 적은 로트가 하나도 들어 있지 않은 용기는 번호만 적은 것과 같습니다. 용기에 든 제품 가운데 일련번호가 있는 것은 용기 번호를 적으면 모두 쓴 것으로 봅니다. 그 일부만 썼으면 꺼낸 기록을 남기세요.
- `total`에서 용기 여러 개를 적고 든 것보다 적게 썼으면 어느 용기에 남았는지 알 수 없으므로, 그 용기를 나중에 쓰거나 보낼 때 묻습니다.
- `total`은 한 기록에 함께 적은 용기와 수량에 적용합니다. 한 공정(`transformationID`)을 기록 여러 건에 나눠 적었고 둘을 함께 적은 기록이 없으면 옵션이 없을 때처럼 읽습니다. 이때 용기에 든 것과 다른 수량은 용기 밖에서 더 쓴 것으로 세고 알리지 않으므로, 용기 번호와 수량을 한 기록에 함께 적으세요.
- 0으로 시작하는 GTIN을 붙인 카톤은 제품으로 읽으므로 `total`을 적용하지 않습니다. 40개가 든 그런 카톤의 번호 옆에 15개라고 적으면 55개를 쓴 것으로 세고 알리지 않습니다. 꺼낸 기록(`unpacking`)을 남기고 공정 기록에는 수량만 적으세요.
- 포장하거나 꺼낸 기록이 빠지면 계산 결과가 틀릴 수 있습니다. 한 포장 기록에 상자 번호와 수량을 함께 적는 경우에는 아래의 포장 약정을 확인하세요.

<a id="mixed-packing"></a>
### 상자 40개와 기재량 43개를 어떻게 읽을까요?

100개를 만들고 40개를 상자에 넣었습니다. 같은 팔레트에 그 상자를 실으면서 같은 로트 43개라고 적었습니다. 거래처가 쓴 수량의 뜻에 따라 계산이 달라집니다.

| 기록 방식 | 상자 밖 수량 | 팔레트 출하량 | 남은 수량 |
|---|---:|---:|---:|
| 상자 포함 합계 `total` | 3 | 43 | 57 |
| 상자 밖 추가분 `extra` | 43 | 83 | 17 |
| 약정 미확인 | 미정 | 43 또는 83 | `null` |

[예제 이력](../kits/full/examples/epcis/mixed-packing.json)에서는 상대가 43개를 받았다고 적었습니다. 먼저 약정을 모른 채 계산하고, 다음에는 [별도 규칙](../kits/full/examples/packing-rules.json)으로 한 건만 합계로 해석해 인수량을 대조합니다.

```sh
node scripts/epcis.cjs trace --root https://id.gs1.org/01/09521000000001/10/RAW1 --file kits/full/examples/epcis/mixed-packing.json --fail-on-review  # 종료 코드 2
node scripts/epcis.cjs trace --root https://id.gs1.org/01/09521000000001/10/RAW1 --file kits/full/examples/epcis/mixed-packing.json --packing-rules kits/full/examples/packing-rules.json --handover --fail-on-review
```

- `packingAmounts`에서 원본 사건(`eventID`), 상자 안 수량(`inside`), 적힌 양(`stated`), 추가분으로 읽은 총수량(`extraTotal`), 포함 합계로 읽은 수량(`inclusiveTotal`), 따로 실은 양(`loose`)을 확인합니다. 각 후보는 그 시점의 두 해석입니다. 이후의 출하량은 해체·폐기·투입 기록에 따라 달라집니다.
- 기존 소비자를 위해 약정이 없으면 `lots[].shipped`에는 추가분으로 계산한 잠정값이 나옵니다. 해당 물량이 나가고도 중복 가능성이 남으면 `LOT_MAY_BE_COUNTED_TWICE`가 뜨고 잔량 확정을 보류합니다. 포장 시점의 모호함이 후속 기록으로 해소될 수 있으므로 최종 판정은 `reviewRequired`와 `alerts`를 함께 보세요.
- 한 `AggregationEvent`의 `ADD`에서 번호가 있는 상자와 같은 로트·단위의 수량이 함께 적혔을 때 적용합니다. 다른 시각이나 다른 팔레트의 수량은 빼지 않습니다. 기재량 3은 상자 안 40을 포함할 수 없으므로 보통 43개로 셉니다. 약정이 합계라면 `PACKING_AMOUNT_CONFLICT`로 알립니다. 하위 수량을 모르거나 상자 연결도 같은 시각에 바뀌면 수량을 추측해 빼지 않습니다.
- 모든 포장 기록에 같은 약정이 있을 때만 `--packing-amount total` 또는 `--packing-amount extra`를 쓰세요. 공정의 `--input-amount`와 별개입니다. 약정을 잘못 지정하면 수량이 잘못 나올 수 있습니다.
- 약정이 섞이면 `--packing-rules`에 로컬 JSON 파일을 줍니다. `rules` 목록에 각 거래처 표시명 `source`, 문서 버전 `revision`, 해석 `amount`(`total`, `extra`, `unknown`), 원본 사건 번호 목록 `eventIDs`를 적습니다. 이름과 버전에는 문자·숫자·점·밑줄·붙임표를 1~64자 사용합니다. 규칙은 1~1,000건, 사건 번호는 전체 50,000개까지입니다. 중복 지정과 일괄 옵션 병용은 거절합니다. 목록에 없는 사건은 미확인으로 둡니다. 적용 근거가 있는 번호만 넣으세요. 표시는 사용자의 설명이며 송신자 인증을 대신하지 않습니다. 약정 파일을 원본과 함께 따로 보관하세요. 원문은 바꾸지 않습니다.
- `--handover`는 거래 문서 유형과 번호가 하나로 특정된 기록을 로트·단위별로 대조합니다. 양쪽 모두 실제 관측을 적은 `ObjectEvent`의 `OBSERVE`여야 합니다. `sent`와 `received`에 각 기록의 수량과 근거가 표시됩니다. 출하 1건 뒤에 수신 측이 직접 수량을 기록한 인수 1건이 있으면 `confirmed`로 대조된 양을, `unconfirmed`로 나머지를 표시합니다. 출하 43개와 인수 30개라면 확인 30개, 미확인 13개입니다. 인수 기록이 없는 43개는 미확인입니다. 분실 여부는 알 수 없습니다. 도착만 기록하거나 상자만 스캔한 경우, 중복 인수, 수량 초과, 거래 문서 불명 등은 자동으로 확정하지 않습니다. 다른 단위는 환산하지 않습니다. 한쪽이 여러 건이면 임의 배분하지 않습니다.
- `--clock-skew-ms`에 두 장비 사이에서 측정한 최대 시각 차이(1~86,400,000밀리초)를 줍니다. 기본값은 없습니다. 유효한 상자 번호 출하 스캔과 근처의 포장 해제 한 건을 맞바꿨을 때 수량이 달라지면 `clockSensitivity.examples`에 두 사건 번호, 시차(마이크로초), 순서별 수량을 표시합니다. 자료에 적힌 시간과 원래 합계는 유지합니다. 직접 수량을 적은 출하, 취소된 스캔, 중간에 다른 변경이 있거나 수량을 모르는 경우에는 대안 수량을 확정하지 않습니다. 50,000쌍을 넘으면 `truncated`와 검토 알림을 냅니다.
- 위 네 옵션은 `contracts statusBasis`에서도 쓸 수 있습니다. 근거와 시각 비교 목록의 `count`, `shownCount`, `omittedCount`는 각각 집계 건수, 표시 건수, 생략 건수입니다. 기본 표시 한도는 목록별 5건이며 `trace --disclosure`는 비교를 마친 전체 근거를 보여 줍니다.

<a id="trace-evidence"></a>
### v0.9.0 출하 시점의 판단 근거

[저장 시각 미상과 이중 포장을 담은 R7 예제](../kits/full/examples/epcis/r7-review.json)는 기록 시점에 따라 어떤 근거를 확인할 수 있는지 보여 줍니다.

```sh
node scripts/epcis.cjs trace --file kits/full/examples/epcis/r7-review.json --root https://id.gs1.org/01/09520123456795/10/R7 --as-of-record-time 2026-12-16T06:00:00Z --single-parent --disclosure --lead-time
```

1001과 1002 두 제품이 출하 후보입니다. 1001은 직접 스캔한 두 팔레트에 모두 연결됩니다. 1002는 오후 1시 20분 해체 기록의 저장 시각을 알 수 없어 이 조회에서는 팔레트 안에 남습니다. 같은 명령에서 `--as-of-record-time`과 그 값을 빼면 파일의 해체 기록도 반영되어 1001만 남습니다.

| 결과 | 판독 방법 |
|---|---|
| `evidencePolicy` | `--disclosure`에서 검토 규칙 버전과 `singleParent` 적용 여부를 표시합니다. 저장 시각 기준을 주면 `recordWindow.at`, 관련 미상 건수 `unknown`과 기준 시각 뒤에 저장된 건수 `later`를 구분합니다. |
| `UNKNOWN_RECORD_TIME` | `reviewRequired=true`입니다. `impact`로 포장, 부적합 등 지속 상태, 계보, 출하·입고 등 영향을 받을 조회 항목을 구분합니다. 한 사건이 여러 항목에 관여할 수 있습니다. |
| `shipments[].packingEvidence`, `receipts[].packingEvidence` | `edges`는 그 시점에 유효한 부모·자식·포장 사건의 연결입니다. `routes[].scannedPaths`는 실제로 스캔된 지점에서 그 제품으로 가는 경로 수입니다. 제품 자체를 스캔한 경우 길이 0인 경로도 한 개입니다. |
| `PACKING_PARENT_CONFLICT` | 사업장에서 한 물체의 동시 직속 포장을 하나만 허용한다면 `--single-parent`를 켭니다. 제품 또는 상위 포장의 동시 직속 부모가 둘 이상이면 검토합니다. 정상 중첩과 해체 후 재포장은 허용합니다. |
| `PACKING_CYCLE` | 상위 포장이 순환하면 추적을 멈추고 경고합니다. 순환의 영향을 받거나 정수 정밀도를 초과한 경로 수는 `null`입니다. |

`--disclosure`에서는 각 스캔의 근거를 표시합니다. 플래그를 생략해도 경쟁하는 포장이나 순환이 있으면 근거를 남깁니다. `scanned`의 원래 순서는 유지하고, `inferred[].container`에는 정렬한 스캔 중 해당 제품에 도달하는 첫 경로의 대표 포장만 표시합니다. 전체 근거는 `edges`로 확인합니다. 스캔되지 않은 다른 부모의 출하를 단정할 수 없습니다. 취소한 출하는 `voided[].prior`에서 당시의 근거를 확인합니다.

조회 범위에는 요청한 대상, 생산 계보와 관련 변환 그룹, 해당 시점에 관련 물건을 담은 포장이 들어갑니다. 누락 시각을 임의로 채우거나 숨겨진 사건을 출하 수량에 더하지 않습니다. `later` 자체는 경고 사유가 아닙니다. `trace --lead-time`에서는 관련 기록이 가려지면 계산을 보류하며, 미확인 사건의 식별자는 가립니다. `fold` 및 단독 `contracts lineageLeadTime`은 전체 입력의 누락을 조사하는 진단 명령이므로 외부에 전달하기 전에 식별자를 확인하세요.

자바스크립트에서 `foldState` 결과를 직렬화한 뒤 복원하면 제외된 사건의 비공개 색인이 없습니다. 이때 `scope_unavailable`은 검토 범위를 좁힐 근거가 없다는 뜻입니다. 원본 문서로 다시 계산할 수 있습니다. 입력에 전혀 없는 사건, 거래처 간 수집 지연, 현물의 실제 위치는 이 검사로 확정할 수 없습니다.

<a id="upgrade"></a>

## 2. PostgreSQL 17 Full 설치와 업그레이드

[기본 설치 안내](upgrade-0.2.md)의 준비 사항을 먼저 확인합니다. 중복 설치를 피하려면 현재 스키마에 맞는 **명령 하나만** 선택합니다. 설치 관리자 권한으로 별도 실습 클러스터에서 검증합니다. 아래에서 `PGTRACE_LAB_DB`는 비밀번호를 포함하지 않는 루프백 접속 문자열입니다. 예제는 POSIX 셸 문법입니다.

| 시작 상태 | 실행 명령 |
|---|---|
| 빈 Full DB | `psql -X -v ON_ERROR_STOP=1 -d "$PGTRACE_LAB_DB" -f kits/full/install.sql` |
| 기본 Full v0.1.0 | `psql -X -v ON_ERROR_STOP=1 -d "$PGTRACE_LAB_DB" -f kits/full/migrations/from_0_1_0.sql` |
| 기본 Full v0.2.0 | `psql -X -v ON_ERROR_STOP=1 -d "$PGTRACE_LAB_DB" -f kits/full/migrations/from_0_2_0.sql` |
| 기본 Full v0.3.0부터 v0.17.x까지 | `psql -X -v ON_ERROR_STOP=1 -d "$PGTRACE_LAB_DB" -f kits/full/migrations/from_0_3_0.sql` |
| Lite | DB 변경이 없습니다. 파일 검사·조회·추적과 실습은 플러그인에서 실행합니다. |

**기존 DB는 이전 스크립트를 실행해야 이 버전의 조회를 쓸 수 있습니다.** 플러그인만 새로 설치하면 DB의 함수와 테이블은 옛 버전 그대로입니다. `mes.shipment_lots`와 `trace.cross_plant_links`가 없어 q01, q02, q09 같은 질의가 오류로 멈춥니다. 세 스크립트는 모두 v0.18.0 스키마로 직접 이전합니다. Superuser로 실행하세요. v0.1.0이 아니면 다른 역할로도 됩니다. [그 역할에 필요한 권한과 바뀌는 것](upgrade-0.2.md#schema-018)을 먼저 읽으세요. 플러그인의 옛 이름을 쓰던 분은 [전환 안내](rename.md)도 확인합니다.

대상 서버가 수정된 스키마라면 역할·소유자·제약·정책을 먼저 비교합니다. 백업을 복구한 사본에서 기존 행, 매핑과 감사 이력을 확인하고 쓰기를 중단한 뒤 실행합니다. 실패 시 트랜잭션은 롤백됩니다. 커밋 후 원상 복구는 검증한 백업과 이전 애플리케이션으로 합니다. 스캐폴딩으로 기존 DB를 이전할 수는 없습니다.

- 기존 `event_id`와 `node_id`, 원 사건 JSON, 정정과 매핑을 보존합니다. 과거 수신 시각을 알 수 없는 행의 `recorded_at`은 이전 작업에서 처음 노출된 시각이고 `migrated=true`입니다. 사전에 저장한 발생 시각은 바뀌지 않습니다.
- [합성 시드](../kits/full/sql/07_demo_seed.sql)는 새로 만든 빈 실습 DB에만 따로 적용합니다. 기존 DB와 운영 데이터에 혼합하지 않습니다. 아래 예시의 공장은 10입니다.
- Full과 Lite의 기존 설치 명령과 `check`, `scaffold`, `capacity`의 명령은 그대로입니다. v0.15.0부터 `check`는 다 확인하지 못하면 종료 코드 3으로 끝나고, `capacity`의 기본 행 크기가 바뀌었습니다. 기존 매핑용 `trace.capture_transformations`도 같은 GS1 컨텍스트 주소를 받습니다. 접두사를 직접 선언한 문서는 `trace.capture_epcis`로 저장하세요.

<a id="postgres"></a>

## 3. 수집, 조회와 MES 연결

`psql` 17이 있는 폴더를 PATH에 절대 경로로 넣거나 `--pg-bin`으로 지정합니다. 현재 폴더에 있는 `psql`은 PATH에 현재 폴더가 들어 있어도 실행하지 않습니다. 실습 전용 `mes_app_rw` 계정의 인증은 관리자가 설정합니다. CLI는 `PGPASSWORD`로 비밀번호를 받습니다. 셸 기록, URL이나 명령 인자에 넣지 마세요. 아래 명령은 이미 Full 스키마와 공장 10이 있는 로컬 실습 DB를 가정합니다. PowerShell에서는 첫 줄을 `$DB = "postgresql://…"`로 바꾸고 비밀번호는 `$env:PGPASSWORD`에 넣습니다.

```text
DB=postgresql://mes_app_rw@127.0.0.1:5432/epcis_lab
node scripts/epcis.cjs capture --db "$DB" --plant 10 --file kits/full/examples/epcis/r7.json
node scripts/epcis.cjs query --db "$DB" --plant 10 --where kits/full/examples/epcis/r7-query.json
node scripts/epcis.cjs capture --db "$DB" --plant 10 --file kits/full/examples/epcis/r7-correction.json
node scripts/epcis.cjs trace --db "$DB" --plant 10 --root https://id.gs1.org/01/09520123456795/10/R7
```

기준 문서 수집 결과는 `inserted=8`입니다. 같은 문서를 재전송하면 `replayed=8`이고 신규 행은 없습니다. 정정 문서는 새 사건 1건과 오류 선언 1건을 남깁니다. 원본을 포함한 일반 조회는 10건이고 `--effective` 조회는 8건입니다. `trace`는 유효 이력으로 계산합니다.

<a id="database-window"></a>
### 사건이 많은 공장에서 추적하기

한 번에 읽는 사건은 10,000건까지입니다. 넘으면 추적하지 않고 `TooLarge`와 전체 건수를 알립니다. 찾는 식별자와 이어진 사건만 읽으려면 `trace`에 `--around`를 줍니다.

```text
node scripts/epcis.cjs trace --db "$DB" --plant 10 --root https://id.gs1.org/01/09520123456795/10/R7 --around https://id.gs1.org/01/09520123456795/10/R7
```

| 옵션이나 결과 | 뜻 |
|---|---|
| `--around <식별자>` | 그 식별자와 `--root`에서 시작해 같은 물건, 용기, 공정, 거래로 이어진 사건을 더 나오지 않을 때까지 따라갑니다. 보통은 `--root`와 같은 값을 줍니다. 이어진 사건도 10,000건까지입니다. |
| `--ge-event-time`, `--lt-event-time` | 읽을 기간의 시작과 끝입니다. 끝 시각은 들어가지 않습니다. `query`에서도 씁니다. 기간 밖의 생산·포장·출하는 읽지 않으므로, 기간 밖에 사건이 있으면 추적 결과에 `WINDOW_LIMITED` 경고와 건수가 붙습니다. |
| `databaseRead` | 실제로 읽은 사건 수(`eventsRead`)와 공장의 전체 사건 수(`eventsInPlant`)입니다. |
| `OTHER_EVENTS_NOT_CHECKED` | `--around`로 읽은 것 말고 다른 사건이 너무 많아 살펴보지 못했습니다. 대상 물건이 이름 없이 용기째 나간 기록 따위가 빠졌을 수 있으면 경고입니다. |
| `STORED_EVENT_REFUSED` | 저장된 사건 가운데 이 버전이 받아들이지 않는 것이 있어 빼고 계산했습니다. `examples`에 사건 ID와 이유가 있습니다. 답과 관계가 없는 사건이면 경고 대신 `notices`에 나옵니다. |

### 조회 전용 계정으로 확인하기

v0.3.1부터 CLI가 접속 계정의 역할 전환 권한을 확인합니다. 조회에는 `qa_recall_ro`를 우선 사용하고, 이 역할로 전환할 수 없는 기본 수집 계정은 `mes_app_rw`로 조회합니다. 두 경우 모두 읽기 전용 트랜잭션에서 공장 범위를 적용합니다. `capture`와 `serve`에는 `mes_app_rw`로 전환할 수 있는 계정이 필요합니다.

별도 셸에서 조회 전용 실습 계정의 비밀번호를 `PGPASSWORD`로 주입하고 다음 명령을 실행하세요. 수집 계정의 비밀번호는 재사용하지 마세요.

```text
READ_DB=postgresql://qa_recall_ro@127.0.0.1:5432/epcis_lab
node scripts/epcis.cjs query --db "$READ_DB" --plant 10 --where kits/full/examples/epcis/r7-query.json
node scripts/epcis.cjs trace --db "$READ_DB" --plant 10 --root https://id.gs1.org/01/09520123456795/10/R7
```

첫 명령은 원료를 사용한 변환 한 건을 찾습니다. 두 번째 명령은 관련 포장·해체·출하 이력까지 읽습니다. v0.3.0 CLI에서 조회 전용 로그인으로 `42501`이 발생했다면 플러그인을 업데이트하세요. 조회 담당자에게 쓰기 역할을 추가할 필요가 없습니다.

### SQL 인터페이스

드라이버로 `SELECT * FROM trace.capture_epcis(%s, %s::jsonb, %s)`를 실행할 때 공장 ID, 문서, 오류 정책을 매개변수로 전달합니다. 같은 트랜잭션에 신뢰된 서버가 `SET LOCAL app.plant_id`를 설정해야 합니다. 사용자가 직접 바꿀 수 있는 세션 설정은 인증 수단으로 쓸 수 없습니다. 기본 수집 함수는 `mes_app_rw`에만 허용됩니다. 조회는 `qa_recall_ro`도 가능합니다.

```sql
BEGIN;
SET LOCAL ROLE qa_recall_ro;
SET LOCAL app.plant_id = '10';

SELECT trace.query_epcis(10, '{
  "MATCH_anyEPCClass": ["https://id.gs1.org/01/09520123456795/10/R7"],
  "GE_eventTime": "2026-12-16T04:00:00Z",
  "LT_eventTime": "2026-12-16T09:00:00Z"
}'::jsonb);

SELECT event_id, event_at, recorded_at, is_declaration, effective
FROM trace.epcis_history
WHERE event->>'bizStep' = 'shipping'
ORDER BY recorded_at, event_id;

SELECT trace.export_epcis(10, true);
COMMIT;
```

| 인터페이스 | 쓰임 |
|---|---|
| `trace.capture_epcis(plant, doc, policy)` | 기본 `rollback`은 오류 시 문서 전체를 취소합니다. `proceed`는 독립 사건별로 처리하고 오류마다 0부터 시작하는 위치(`index`)와 이유(`message`)를 돌려줍니다. `rollback`의 오류에는 `DETAIL`에 위치가 있습니다. 정정이 있는 문서는 `rollback`만 허용합니다. |
| `trace.query_epcis(plant, filter, effective)` | 기본 `false`로 원본과 오류 선언을 각각 반환합니다. 결과는 `EPCISQueryDocument`의 `epcisBody.queryResults.resultsBody.eventList`에 있습니다. |
| `trace.export_epcis(plant, effective)` | 새 `EPCISDocument`에 `epcisBody.eventList`를 담습니다. 기본은 전체 이력입니다. 다른 저장소로 옮길 때는 1,000건 이하로 분할하고 선언·대체 관계를 유지합니다. |
| `trace.epcis_history` · `trace.epcis_effective` | 공장별 전체 이력과 현재 유효한 주장입니다. 수신 시각은 DB가 부여합니다. |
| `trace.epcis_corrections` | 잘못된 사건 ID와 대체 사건 ID 사이의 연결입니다. |
| `trace.capture_transformations` | [명시한 자재 UUID](upgrade-0.2.md)로 입력·출력이 완전한 변환만 MES 계보에 연결합니다. 같은 사건을 먼저 일반 수집해도 기존 행을 사용합니다. 매핑된 변환만 `trace.export_transformations`에 나타납니다. |

동일 공장과 ID의 비교에서는 `recordTime`을 제외합니다. 최초 본문을 덮어쓰지 않습니다. 오류 선언은 시각과 선언 자체를 제외한 나머지 필드가 원 사건과 동일해야 합니다. 원 사건은 이미 존재하거나 함께 들어와야 합니다. `correctiveEventIDs`가 있다면 대체 사건도 같은 조건을 만족해야 합니다. 자기 참조, 순환과 기존 선언 변경을 거부합니다. 정정 선언은 원 사건과 같은 ID를 사용합니다. 실제로 나중에 발생한 출하 취소와 구분합니다.

일반 수집은 물리 재고, 품질 보류, 설비 보정 기록이나 내부 출하 테이블을 변경하지 않습니다. 보관 단위는 JSONB 사건이며 입력 문서의 바이트, 전체 머리말이나 서명을 보관하지 않습니다. 서명·감사 증거가 필요하면 수집 전 원문을 별도로 보존하세요.

<a id="http"></a>

## 4. 로컬 HTTP 실습

이미 준비한 실습 DB에만 연결합니다. 로컬 인터페이스는 **공장 하나**를 다루며 주소는 `127.0.0.1`로 고정합니다. 포트를 생략하면 운영체제가 선택한 주소를 시작 시 출력합니다. 예제는 POSIX 셸과 Node.js를 사용합니다. `PGPASSWORD`는 실습용 자격 증명 관리 수단에서 주입합니다.

```text
export PGTRACE_EPCIS_TOKEN="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
export PGTRACE_EPCIS_READ_TOKEN="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
node scripts/epcis.cjs serve --db "$DB" --plant 10 --port 8091
```

같은 실습용 토큰을 환경에서 전달받은 클라이언트에서 다음 예제를 실행합니다. `PGTRACE_EPCIS_READ_TOKEN`은 선택 사항이며 `GET /events`, `GET /events/{eventID}`와 해당 `OPTIONS`만 허용합니다. 두 토큰이 읽는 사건의 공장과 필드 범위는 같습니다. 별도 거래처용 접근 통제를 제공하지 않습니다.

```js
// Save as demo-client.mjs in the checkout. Use an empty EPCIS event store.
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
const base = 'http://127.0.0.1:8091';
async function call(path, method = 'GET', body) {
  const url = new URL(path, base);
  if (url.origin !== base) throw Error('Unexpected origin');
  const res = await fetch(url, {
    method, body, redirect: 'error', signal: AbortSignal.timeout(20000),
    headers: { Authorization: 'Bearer ' + process.env.PGTRACE_EPCIS_TOKEN,
      'Content-Type': 'application/json', Accept: 'application/json' }
  });
  if (!res.ok) throw Error('HTTP ' + res.status);
  return res;
}
const input = await readFile('kits/full/examples/epcis/r7.json');
const receipt = await call('/capture', 'POST', input);
if (receipt.status !== 202 || !receipt.headers.get('location')) throw Error('Missing receipt');
let job;
for (let i = 0; i < 100; i++) {
  job = await (await call(receipt.headers.get('location'))).json();
  if (!job.running) break;
  await delay(100);
}
if (job.running || !job.success) throw Error('Check final capture status');
let next = '/events?perPage=3';
let count = 0;
while (next) {
  const page = await call(next);
  count += (await page.json()).epcisBody.queryResults.resultsBody.eventList.length;
  next = /<([^>]+)>; rel="next"/.exec(page.headers.get('link'))?.[1];
}
console.log(job.counts, count);
```

| 경로 | 동작 |
|---|---|
| `OPTIONS /capture`, `OPTIONS /events` | 지원 버전, 수집 크기와 정책을 확인합니다. |
| `POST /events` | 최상위 `@context`와 ID가 있는 단일 사건을 받아 성공 시 201과 `Location`을 반환합니다. |
| `POST /capture` → `GET /capture/{captureID}` | 문서 접수는 202입니다. `running=false`가 될 때까지 확인하고 `success`, `counts`, `errors`를 읽습니다. 이유와 할 일은 `errors[].detail`에 있습니다. 헤더 `GS1-Capture-Error-Behaviour`로 `rollback` 또는 `proceed`를 지정합니다. |
| `GET /events`, `GET /events/{eventID}` | 전체 이력에서 조회합니다. URI를 경로에 넣을 때는 `encodeURIComponent`로 한 번 인코딩합니다. |
| `POST /queries` | `{"name":"R7-transform","query":{...}}` 형태입니다. `query`에 [실습 조건](../kits/full/examples/epcis/r7-query.json)을 넣습니다. |
| `GET /queries`, `GET /queries/{name}`, `GET /queries/{name}/events`, `DELETE /queries/{name}` | 등록 목록·조건 확인, 실행과 삭제입니다. 삭제해도 사건은 보존됩니다. |

- `application/json`만 받습니다. 초과 본문은 413, 너무 긴 조회 URL은 414, 지원하지 않는 요청 형식은 415입니다. 요청을 거절하면 응답을 바로 보내고, 남은 본문은 64 MiB나 15초까지만 읽고 버립니다. 그 안에 끝나지 않으면 연결을 끊습니다. 조회 중 한 페이지의 기본 크기는 30건, 최대는 1,000건입니다. 다음 주소는 응답 `Link`의 `rel="next"`를 그대로 따릅니다.
- 페이지는 첫 조회 시점의 결과를 60초간 고정합니다. 만료 시 처음부터 같은 구간을 다시 조회하고 ID와 선언 여부로 중복을 제거합니다. 모든 페이지를 끝낸 다음에만 수신 시각 체크포인트를 갱신합니다. 지연 커밋을 고려해 구간을 겹쳐 읽고 원장과 대조합니다.
- 서버를 종료하면 진행 상태, 등록한 조회와 페이지가 사라집니다. 완료된 접수 정보의 보관 시간은 15분입니다. 저장한 사건은 PostgreSQL에 남습니다. 프로세스 중단 후에는 원장과 대조합니다. 실습 서버를 외부로 노출하지 마세요.

<a id="profile"></a>

## 5. 수집 규칙과 조회 범위

[GS1 EPCIS 2.0.1 배포 파일](https://ref.gs1.org/standards/epcis/2.0.1/artefacts)을 기준으로 한 제조 실습용 하위 집합입니다. 문서의 `schemaVersion`은 `"2.0"`이나 `"2.0.0"` 같은 문자열입니다. 1.2 문서는 먼저 2.0으로 바꿔야 합니다. `eventID`가 없는 사건도 읽습니다. 보고서에서는 내용으로 만든 ID(`urn:epcis-cbv:…`)로 구분하고 `DERIVED_EVENT_ID`로 알리며, `query`가 내는 문서에는 써넣지 않습니다. 내용이 같은 사건이 두 번 오면 한 건으로 셉니다. 한 문서에 수량까지 같은 사건이 둘이면 정말 두 번 있었던 일인지 알 수 없으므로 `EQUAL_EVENTS_WITHOUT_ID`로 검토를 요청합니다. 두 문서에 하나씩 있으면, 내용으로 만든 ID가 구별하지 않는 값이 두 기록에 서로 다르게 적혀 있을 때만 요청합니다. 확장 필드의 `01`과 `1`, 인증 정보, 설명이 그런 값입니다. 인증 정보나 설명이 한쪽에만 있으면 묻지 않습니다. 시각, 업무 단계, 물건, 수량은 모두 같은데 시차나 장소 같은 다른 필드가 다르면 두 건으로 세고, 사본일 수 있다고 `POSSIBLE_COPY_OF_EVENT`로 알립니다. 출하나 포장처럼 수량을 더하는 사건이면 경고이고, 센서 기록이나 검사처럼 보기만 한 사건이면 참고입니다. 두 사건에 모두 `eventID`가 있으면 묻지 않습니다. 데이터베이스에 저장하거나 나중에 정정할 사건에는 `eventID`가 있어야 합니다. 이 검사만으로 CBV의 모든 발급 규칙을 검증할 수는 없습니다.

| 사건 | 지원하는 조건과 계산 |
|---|---|
| `ObjectEvent` | `action`과 객체 목록 또는 수량을 받습니다. 물리적 위치 관측은 `OBSERVE`, 센서와 `readPoint`가 있으면 객체를 생략할 수 있습니다. 나가고 들어온 기록에서 직접 스캔한 것과 포장으로 추론한 것을 구분합니다. |
| `AggregationEvent` | `ADD`와 `DELETE`는 부모가 필요합니다. `OBSERVE`는 이전 구성을 덮어쓰지 않습니다. `DELETE`에서 두 자식 목록을 모두 비우거나 생략하면 전량 해체입니다. 부모는 번호가 하나뿐인 용기여야 합니다. 로트나 종류의 번호이면 `CONTAINER_WITHOUT_SERIAL`로 검토를 요청합니다. |
| `AssociationEvent` | 모든 동작에서 부모가 필요합니다. 부착 관계는 포장과 나눠 `associations`에 보여 줍니다. 조립품에 붙인 부품은 조립품과 함께 나간 것으로 셉니다. |
| `TransactionEvent` | 비어 있지 않은 거래 목록이 필요합니다. 지정한 부모도 거래 대상에 포함합니다. 대상 목록을 모두 비우고 부모도 생략한 `DELETE`는 전체 연결을 해제합니다. 대상 없이 부모만 적은 `DELETE`는 표준이 뜻을 정하지 않아 `Unsupported`로 거절합니다. 떼어 낼 물건을 적거나 부모를 빼세요. |
| `TransformationEvent` | `action`을 쓰지 않습니다. 입력과 출력이 있어야 합니다. 같은 `transformationID`로 나눠 기록할 때는 한쪽만 있는 사건도 처리합니다. 산출·출하 뒤에 투입이 기록되면 가능한 기여 관계를 표시하고 검토를 요청합니다. 이곳에 있던 제품이나 돌아온 제품이 대상 원료와 함께 다시 공정에 들어가 그대로 나오면(수리·재작업) 그 공정부터 대상으로 봅니다. 그 전의 출하와 그 전에 만든 제품은 넣지 않고 `EARLIER_THAN_REWORK`로 알립니다. 제품이 이미 나갔거나 다 쓰였는데 돌아온 기록이 없으면 공정을 늦게 적은 것으로 보고 처음부터 대상으로 셉니다(`LATE_TRANSFORMATION_INPUT`). 거래처가 자기 장소에서 받은 기록은 돌아온 기록이 아닙니다. |

- `eventTime`에는 시차를 적습니다. 소수점 아래 자릿수는 제한이 없습니다. 비교와 계산은 마이크로초(6자리)까지 하고 그 아래는 버리므로, 마이크로초까지 같은 두 시각은 같은 시각으로 봅니다. `eventID`가 없는 두 사건이 같은 사건인지는 CBV 해시처럼 1000분의 1초(밀리초)까지만 비교합니다. 그보다 짧은 간격으로 일어난 두 사건이면 각각 `eventID`를 넣으세요. `eventTimeZoneOffset`은 현장의 숫자 시차입니다. 센서 시각이 사건 시각보다 늦으면 `SENSOR_TIME_AFTER_EVENT`로 검토를 요청하고, 발신 검사(`--cbv compliant`)에서는 오류입니다. 센서 구간의 시작은 끝보다 앞서야 합니다. 오류 선언의 시각은 사건 시각보다 이를 수 있습니다. 틀린 시각을 바로잡는 선언이 그렇습니다. 이때는 `validate`가 `DECLARATION_BEFORE_EVENT_TIME`으로 알립니다.
- 확장 필드는 접두사를 선언하고 씁니다. 객체와 목록도 담을 수 있고, 깊이 20단계와 사건마다 값 20,000개까지 읽습니다. `cbvmda:lotNumber`와 `gs1:hasBatchLotNumber`처럼 GS1 접두사가 붙은 필드는 선언 없이 읽습니다. 이 두 필드에는 로트 번호 대신 로트의 식별자(LGTIN URN, Digital Link)를 적어도 됩니다. `cbvmda:` 이름은 CBV 2.0 9절의 목록과 대조하고, `gs1:` 이름은 목록이 없어 대조하지 않습니다.
- 수량만 있으면 양의 정수 개수, 단위가 있으면 양의 수입니다. 수량과 단위가 모두 빠지면 미상입니다. `childQuantityList`를 개별 시리얼로 환산하지 않습니다. 로트 수량은 단위별로 더해 `lots`에 보여 줍니다. 한 목록에 같은 로트가 두 줄이면 단위가 같은 줄끼리 더합니다. 데이터베이스에는 두 줄 그대로 저장합니다. 클래스 수량에 대한 잔량 원장이 필요하면 별도의 단위·감모 규칙을 확정합니다.
- `persistentDisposition`의 `set`과 `unset`은 품질 상태를 갱신합니다. 이동 사실만으로 부적합을 해제하지 않습니다. 포장 관계는 추가 시각 포함·삭제 시각 제외로 계산합니다. 같은 시각에는 포장, 해체, 스캔 순서로 평가합니다. 이는 실습의 운영 규칙입니다. 분 단위 시계를 위한 예외가 셋 있습니다. 자식 목록 없는 `DELETE`는 그 시각 전부터 있던 것만 비우고, 같은 시각에 넣은 것은 남깁니다. 도착 스캔은 그 시각까지 들어 있던 것을 셉니다. 이미 채워진 용기를 같은 시각에 쓰고 다시 채웠다면 먼저 쓴 것으로 봅니다. 순서에 따라 답이 달라지면 `ORDER_AT_SAME_TIME_UNKNOWN`으로 검토를 요청합니다.
- `void_shipping`(출하 취소)은 원료로 조회 범위를 좁히기 전의 **전체 출하 이력**을 확인합니다. 앞선 출하 한 건에서 스캔한 물건의 전부 또는 일부를 취소하면 그만큼만 뺍니다. 취소 근거는 `voided`에 남습니다. 어느 출하를 취소하는지 확실하지 않으면 출하를 그대로 두고 `REVIEW_VOID_SHIPPING`을 표시합니다. 한 출하를 두 번 적고(`shipping`과 `departing`, 수량과 그 수량이 든 용기, 출하 명세와 도크 스캔) 하나만 취소했을 때도 표시합니다. 이때는 취소한 기록만 빼고 나머지는 남겨 둡니다.
- `@context`에는 GS1이 공개한 EPCIS 2.0 컨텍스트 주소를 씁니다. 판본을 고정한 주소([2.0.1](https://ref.gs1.org/standards/epcis/2.0.1/epcis-context.jsonld), 2.0.0), [표준 주소](https://ref.gs1.org/standards/epcis/epcis-context.jsonld), GS1의 GitHub 주소를 모두 받습니다. 그 뒤에 자기 접두사를 선언합니다. 이름은 자유롭고 주소는 `http`, `https`, `urn` 가운데 하나입니다. 접두사가 붙은 이름에는 형식을 정할 수 있고, 이때 주소를 다시 적어도 됩니다(`"ext:day": { "@id": "https://example.com/vocab/day", "@type": "xsd:date" }`). 접두사가 주는 주소와 똑같아야 하며, 다르면 두 주소를 보여 주고 `Unsupported`로 거절합니다. [센서 예제](../kits/full/examples/epcis/cold-chain.json)를 참고하세요.
- 다른 컨텍스트 주소가 있으면 내려받지 않고 `CONTEXT_NOT_READ`로 알립니다. 문서에 선언하지 않은 접두사의 필드가 있으면 그 주소가 정한 것일 수 있으므로 읽습니다. `validate`는 이런 접두사를 `UNDECLARED_PREFIX`로 알립니다. 뜻은 모르므로 필요한 접두사는 문서에 직접 선언하세요. 다른 주소가 없는데 접두사를 선언하지 않았으면 오류입니다. `@vocab`이나 표준 이름의 뜻을 바꾸는 선언은 `Unsupported`로 거절합니다.
- 데이터베이스 수집(`epcis capture`, `POST /capture`)도 같은 GS1 컨텍스트, 접두사, 확장 필드를 받습니다. 컨텍스트와 접두사 선언만 하나로 정리해 보내고, 사건은 작성자가 쓴 그대로 저장합니다. 한 공장에서 같은 접두사를 두 주소로 쓸 수는 없습니다. 다른 컨텍스트 주소가 있는 문서, `epcisBody`에 `eventList` 말고 다른 필드가 있는 문서, `eventID`가 없는 사건은 `Unsupported`로 거절하고 무엇을 고쳐야 하는지 알립니다. 저장하지 않은 것은 나중에 `trace --db`가 알릴 수 없기 때문입니다. 번호나 용어에 쓴 접두사를 선언하지 않고 저장한 사건을, 그 접두사를 선언한 문서로 다시 보내면 `Conflict`(HTTP에서는 409)로 거절합니다. 저장한 사건은 바뀌지 않아서, 그대로 받으면 새 선언이 버려지기 때문입니다. 저장한 사건을 `errorDeclaration`으로 철회하고 새 `eventID`로 보내세요. 문서 머리의 필드(`creationDate`, `sender`, 회사가 덧붙인 필드)와 `epcisHeader`의 기준 정보는 저장하지 않습니다. 필요하면 원본 문서를 보관하세요.
- 파일·HTTP 입력은 한 건에 4 MiB, 수집 문서는 최대 1,000사건입니다. 파일은 16개까지 함께 읽습니다. CLI는 중복 JSON 키, 읽으면 자릿수를 잃는 숫자, 잘못된 UTF-8을 거부합니다. 센서의 측정값은 `21.300000000000001`이나 `1.5e20`처럼 적은 것도 읽으며, 크기는 1e150까지입니다. 9007199254740991보다 큰 측정값이 든 사건은 해시를 계산하지 않고 이유를 알립니다. SQL에 JSONB를 직접 넘기면 이미 변환된 값을 받으므로 원본에서 먼저 검사합니다.
- GS1 번호는 종류마다 길이, 글자, 검증 숫자를 확인합니다. AI 00·01·414·417이 틀리면 `validate`가 오류로 거절합니다. 그 밖의 종류가 틀리면 글자 그대로 비교하고 `UNREADABLE_IDENTIFIER`로 검토를 요청하며, `cbv validate`에서는 오류(`IdentifierSyntax`)입니다. 발급 주체나 소유권은 검증하지 않습니다. 선언한 접두사로 줄여 쓴 식별자(`ext:dock1`)는 전체 주소로 읽습니다. 리콜 계산은 [16개 스킴](#dl)의 URN과 회사 도메인 주소를 `https://id.gs1.org` 주소로 연결하고 `aliases`에 표시합니다. 회사 주소에 GS1 번호처럼 보이는 숫자가 여럿이면 끝에서부터 찾아 처음으로 형식이 맞는 식별자를 씁니다. `https://example.com/room/401/A1`처럼 회사 코드가 없는 주소는 GS1 식별자로 읽지 않고 그대로 둡니다. 옛 짧은 이름(`/gtin/…/lot/…/ser/…`)은 번호(`/01/…/10/…/21/…`)와 같게 읽습니다.
- 수량 목록에 적은 팔레트 번호나 일련번호는 물건 하나로 읽습니다. 모든 줄을 수량으로 적는 시스템이 많기 때문입니다. 수량이 1이 아니면 `UNIT_IN_LIST_OF_AMOUNTS`로 검토를 요청합니다.
- GS1 번호가 아닌 주소도 표기만 다르면 같은 물건으로 봅니다. `https://example.com/부품/1`과 `https://EXAMPLE.com/%eb%b6%80%ed%92%88/1`이 그렇습니다. 서버 이름과 `urn:uuid:`의 대소문자, 퍼센트 표기의 대소문자, 퍼센트로 적을 필요가 없는 글자, 적지 않아도 되는 포트(`https`의 `:443`), 한글 도메인의 `xn--` 표기를 맞춰 비교하고, 결과에는 읽기 쉬운 쪽을 보여 줍니다. `eventID`와 주문 번호도 이렇게 비교하며, 이 둘은 먼저 나온 표기로 보여 줍니다. `%2F`(빗금)처럼 뜻이 달라지는 글자, 경로의 대소문자, 끝의 빗금은 그대로 구분합니다. 화면에는 같아 보이지만 글자 구성이 다른 두 이름은 `IDENTIFIER_LOOKS_THE_SAME`으로 검토를 요청합니다. 조회 문서와 해시에는 작성자가 쓴 표기를 그대로 씁니다.
- <a id="almost-the-same"></a>로트 `RM-77`과 `rm77`처럼 한 번호를 두 가지로 적은 것 같으면, 서로 다른 번호로 두고 `IDENTIFIER_ALMOST_THE_SAME`으로 묻습니다. GS1 번호, 회사 주소, 공정 번호, 제품에 적은 로트 번호(`ilmd`)를 모두 봅니다. 데이터베이스에서 직접 실행하는 SQL 조회는 이 비교를 하지 않으므로, 번호를 다르게 적는 시스템이 있으면 `trace --db`를 쓰세요.
  - **묻는 것:** 대소문자, 구분 기호(`-`, `_`, `.`, `/`, 빈칸, 여러 가지 줄표)와 숫자 앞의 0이 다른 번호, 전각 글자, 날짜를 적는 모양(`2026-01-11`, `2026-1-11`, `20260111`), 표 계산 프로그램이나 스캐너가 덧붙인 글자(`12345.0`, `'0012345`, `*RM-77*`)입니다. 회사 주소에서는 `http`와 `https`, 앞에 붙은 `www.`, 끝의 빗금만 다른 것도 묻습니다.
  - **묻지 않는 것:** 숫자 사이에 기호가 있고 없는 번호는 뜻이 다르다고 봅니다. `L1-1`과 `L11`이 그렇고, `2612-001`에서 기호를 뺀 `2612001`도 묻지 않습니다. 글자나 숫자 자체가 다른 번호(`RM-78`), 다른 말이 붙은 번호(`LOT RM-77`), 연도를 줄이거나 순서를 바꾼 날짜(`01.12.2026`), 표 계산 프로그램이 `2.612E+11`로 바꾼 번호, 크기 `1.05`와 `1.5`도 묻지 않습니다. GIAI에서 회사 번호 바로 뒤의 0도 어디까지가 회사 번호인지 알 수 없어 묻지 않습니다. 장소, 주문, 센서 장치의 번호는 비교하지 않습니다.
  - **한 사건이 둘을 구별했을 때:** 한 사건에서 함께 만든 두 일련번호는 서로 다른 물건입니다. 로트의 라벨을 바꾼 공정처럼 한쪽이 들어가 다른 쪽이 나왔고 들어간 쪽을 다른 데 쓰지 않았으면, 그 사건이 둘을 이어 주므로 묻지 않습니다.
  - 대소문자만으로 물건을 구별하는 짧은 번호(`00a`와 `00A`)를 따로따로 기록하면, 기록이 온전해도 물을 수 있습니다.
- 접두사를 선언하지 않은 `ext:pump1` 같은 이름은 회사가 정한 이름으로 읽습니다. 같은 글자로 끝나는 전체 주소(`https://example.com/id/pump1`)나 URN이 함께 있으면 같은 물건일 수 있으므로 `IDENTIFIER_PREFIX_NOT_READ`로 검토를 요청합니다. GS1 번호는 번호 전체가 같을 때만 묻습니다. 그래서 `tote:7`과 일련번호 7인 제품은 서로 다른 물건으로 보고 묻지 않습니다.
- GS1 번호 뒤에 다른 숫자 쌍이 붙은 주소는 그 쌍이 무엇인지에 따라 다르게 읽습니다. 날짜(`/17/271231`), 중량·치수(`/3103/000195`), 제품 변형(`/22/2A`)은 빼고 읽습니다. 그 밖의 GS1 번호(AI)는 일련번호가 함께 있을 때만 빼고 읽습니다. `/01/<GTIN>/2026/1`처럼 GS1 번호가 아닌 숫자가 붙으면 주소 전체를 그 물건의 이름으로 씁니다. 그래서 `/2026/1`과 `/2026/2`는 서로 다른 물건입니다. 해시는 이런 주소를 이유와 함께 거절합니다.
- 읽지 못한 번호는 `UNRESOLVED_EPC_SCHEME`으로 알립니다. 대상과 같은 사건에 있거나, 대상이 나간 기록이 없는데 그 번호가 출하·입고·포장·투입에 나오면 대상의 다른 표기일 수 있으므로 경고(`alerts`)입니다. 품목이 다르다고 읽히거나 이동하지 않은 번호는 참고(`notices`)입니다. 회사 도메인 주소도 GS1 번호를 적으려던 것으로 보이면 같은 규칙을 따릅니다. 검증 숫자가 틀린 `/01/<GTIN>/21/A1`이나 뒤에 다른 말이 붙은 `/01/<GTIN>/21/A1/info`가 그렇습니다. `/01/<GTIN>/units/17`처럼 맞는 GS1 번호 뒤에 회사가 정한 이름을 붙인 주소는 적힌 그대로 추적합니다. 그 물건이 나간 기록이 있으면 참고이고, 나간 기록이 없을 때만 경고입니다. 방·주문·공정 주소처럼 GS1 번호로 보이지 않는 주소와 `/machine/402/202612260001`처럼 날짜로 시작하는 번호는 알리지 않습니다.

<a id="query"></a>
### 조회 조건

`--where`에는 [조건 객체](../kits/full/examples/epcis/r7-query.json) 또는 `name`과 `query`를 가진 조회 정의를 줍니다. 필드 사이에는 AND, 한 필드의 목록 안에는 OR를 적용합니다. HTTP GET은 쉼표로 구분한 목록을 URL 인코딩합니다. 시차의 더하기 기호도 인코딩합니다.

| 조건 | 예시 결과와 범위 |
|---|---|
| `eventType`, `EQ_action`, `EQ_eventID`, `EQ_bizStep`, `EQ_disposition` | 기준 이력에서 `EQ_bizStep=["shipping"]`은 6번 사건 하나입니다. |
| `GE_eventTime`, `LT_eventTime`, `GE_recordTime`, `LT_recordTime` | 시작 포함·끝 제외입니다. 파일에는 `recordTime`이 없을 수 있습니다. |
| `MATCH_epc`, `MATCH_parentID`, `MATCH_inputEPC`, `MATCH_outputEPC`, `MATCH_anyEPC` | P를 `MATCH_epc`로 찾으면 2·6·7번입니다. `MATCH_anyEPC`에는 3·4·8번의 부모도 포함됩니다. 식별자는 전체 주소로 정확히 비교하며, `ext:dock1`처럼 접두사로 적은 것도 전체 주소로 찾습니다. 추적과 달리 URN과 웹 주소, `가`와 `%EA%B0%80`은 서로 다른 값이므로 문서에 적힌 표기를 모두 나열하세요. 업무 단계, 상태와 오류 이유는 `shipping`, `cbv:BizStep-shipping`, 웹 주소 가운데 어느 표기로도 찾습니다. |
| `MATCH_epcClass`, `MATCH_inputEPCClass`, `MATCH_outputEPCClass`, `MATCH_anyEPCClass` | R7은 변환 입력에 있으므로 `MATCH_epcClass`에는 없고 `MATCH_anyEPCClass`에 한 번 나타납니다. |
| `EQ_readPoint`, `EQ_bizLocation`, `EQ_transformationID`, `EXISTS_sensorElementList` | 판독 지점과 업무 위치를 구분합니다. `EXISTS`는 정수 플래그의 존재로 동작합니다. |
| `EXISTS_errorDeclaration`, `EQ_errorReason`, `EQ_correctiveEventID` | 선언이 있는 사건에 적용합니다. 원본과 대체 사건 전체를 보려면 필터를 넓힙니다. |

CLI와 HTTP는 추가로 `EQ_persistentDisposition_set`과 `EQ_persistentDisposition_unset`, `GE_errorDeclaration_Time`과 `LT_errorDeclaration_Time`, 거래·출발·도착 유형별 필터(예를 들어 `EQ_bizTransaction_prodorder`), `orderBy`, `orderDirection`, `eventCountLimit`, `maxEventCount`를 지원합니다. SQL 함수는 위 표의 조건을 처리합니다. PostgreSQL 기본 조회가 10,000건을 넘으면 전체 건수를 알리고 멈춥니다. 조회 조건이나 `--ge-event-time`, `--lt-event-time`으로 기간을 줄이세요. 추가 필터와 페이지 분할은 그 이후에 적용됩니다. 알 수 없는 조건과 EPC 패턴 질의는 거부합니다.

<a id="hash"></a>
### 해시를 확인하는 방법

[CBV 2.0 8.9절](https://ref.gs1.org/standards/cbv/2.0.0/#page=93)의 속성 순서, 목록 정렬, UTC 밀리초, CBV 표기, 식별자 변환을 적용합니다. EPC URN과 회사 도메인의 GS1 Digital Link는 어느 필드에 있든 `https://id.gs1.org` 주소로 바꿔 계산합니다. 장소와 센서 안의 확장도 들어갑니다. 밀리초보다 자세한 시각은 반올림합니다. 실습 출하 사건의 해시 입력은 293바이트입니다. 회사 도메인 주소에 GS1 번호가 둘 이상이고 참조 구현과 다르게 읽히면 계산하지 않습니다.

```text
ni:///sha-256;a33fa24f9f5ede15322e6434ede5f851689c1c7522dfc536f6d84656bbdfe009?ver=CBV2.0
```

문서에 사건이 여럿이면 사건마다 `match`(일치), `mismatch`(불일치), `no-hash-id`(사건 ID가 해시가 아님), `declaration`(오류 선언), `unsupported`(계산하지 못함)로 표시합니다. 불일치가 있으면 종료 코드 2, 계산하지 못한 사건이 있으면 3입니다. **해시가 맞다는 것은 내용이 ID와 같다는 뜻이지 누가 만들었는지를 증명하지 않습니다.** 저장할 때는 해시를 자동으로 검사하지 않으므로 필요하면 먼저 확인하세요.

**`match`는 글자까지 같다는 뜻이 아닙니다.** 표준은 숫자로 읽히는 글을 숫자로 바꿔 계산합니다. 그래서 로트 번호 `0100`, `+100`, `100.0`, `100`은 해시가 모두 같고, 누가 `0100`을 `100`으로 고쳐도 `match`입니다. 이렇게 바뀐 글이 있으면 그 위치를 `respelled`에 적습니다. 원래 `100`이라고 적힌 값에는 표시가 없습니다. 로트 번호를 구분해야 하면 `L0100`처럼 글자를 넣거나 서명된 봉투로 원본을 확인하세요. `hexBinaryValue`도 같아서 `0012`와 `12`의 해시가 같습니다.

오류 선언에는 원 사건 ID를 사용합니다. [공개 참조 구현](https://github.com/RalphTro/epcis-event-hash-generator)의 예제와 만들어 낸 사건으로 [비교](../test/vectors/README.md)했습니다. 계산 방법이 정해지지 않은 필드가 있으면 추측하지 않고 어느 필드인지, 대신 어떻게 적으면 되는지 알리며 멈춥니다. 선언하지 않은 접두사의 필드가 그렇습니다. 필드 이름을 `urn:epcglobal:cbv:mda:lotNumber`처럼 전체 주소로 적어도 계산하지 않으므로 `cbvmda:lotNumber`처럼 접두사로 적으세요. 이름이 `List`로 끝나는 확장 필드도 계산하지 않습니다. 회사가 만든 필드면 다른 이름으로 적으면 됩니다. GS1이 정한 `cbvmda:farmList`, `cbvmda:vesselCatchInformationList`, `cbvmda:certificationList`는 이름을 바꾸지 말고, 그 사건의 `eventID`를 해시 대신 UUID(`urn:uuid:…`)로 주세요. `@context`가 GS1의 GitHub 주소(`https://gs1.github.io/…`)뿐인 문서에 접두사 없이 적은 측정 종류나 경보 이름도 그렇습니다. 그 초안은 이 이름에 다른 주소를 주기 때문입니다. `https://ref.gs1.org/standards/epcis/epcis-context.jsonld`를 적으면 계산합니다. 사건 ID가 정식 컨텍스트로 계산한 해시와 같으면 초안 주소여도 `match`입니다. 글의 처음이나 끝에 보이지 않는 문자(U+FEFF, U+0085, U+001C~U+001F)가 있을 때, 주소가 빗금으로 끝날 때, `hexBinaryValue`가 `12e4`처럼 지수로 읽힐 때도 멈춥니다. XML 문서는 [참조 해시 계산기](https://github.com/RalphTro/epcis-event-hash-generator)를 쓰세요.

<a id="v060"></a>
### 식별자 변환, 시점 재구성, 봉투, 선택 기능

이 절의 기능은 새 하위 명령이나 옵션을 줄 때만 동작합니다.

<a id="dl"></a>
#### EPC URN ↔ GS1 Digital Link

```sh
node scripts/epcis.cjs dl translate --value urn:epc:id:sgtin:234567890.1123.9999 --to dl
node scripts/epcis.cjs dl translate --value https://id.gs1.org/00/012345666638689852 --to urn --gcp-length 6
node scripts/epcis.cjs dl validate --value https://id.gs1.org/414/1234567890111/254/1111 --gcp-length 10
node scripts/epcis.cjs dl schemes
```

SGTIN, LGTIN, SSCC, SGLN, PGLN, GRAI, GIAI, GSRN, GSRNP, GDTI, CPI, SGCN, GINC, GSIN, ITIP, UPUI 16개 스킴을 지원합니다. 체크디지트, 길이, 쓸 수 있는 문자를 두 방향에서 같은 표로 검증합니다. 체크디지트가 없는 GIAI·CPI·GINC는 `checkDigit`이 `none-in-this-key`입니다. 회사 도메인 주소와 물음표 뒤의 값이 붙은 주소도 읽으며, 식별자에 들어가지 않은 부분은 `dropped`에 적습니다. URN에는 체크디지트가 없으므로 URN→Digital Link에서 계산하고, Digital Link→URN에서는 검증합니다. Digital Link→URN에는 회사 코드(GS1 Company Prefix)의 길이가 필요합니다. 자동으로 찾지 않으니 `--gcp-length`, 반복 `--gcp-prefix <prefix>=<length>`, 또는 `--gcp-table <json>`으로 주세요. 없으면 추측하지 않고 `GcpLengthRequired`, 종료 코드 2로 멈춥니다. 확장이 없는 장소는 `urn:epc:id:sgln:9521234.56789.0`처럼 `.0`으로, 일련번호가 없는 자산·문서·쿠폰은 `urn:epc:idpat:grai:9521234.56789.*`처럼 종류를 가리키는 URN으로 적습니다. 일련번호·로트·장소 확장이 `.`이나 `..`뿐이면 두 방향 모두 거절합니다. 웹 주소에서는 폴더 이동으로 읽혀 사라지기 때문입니다. 회사 코드 등기 조회와 태그(TDS binary) 변환은 다루지 않습니다.

<a id="fold"></a>
#### 특정 시점의 이력 재구성(`fold`)

사건이 **일어난** 시각(`eventTime`)과 저장소가 그 사건을 **알게 된** 시각(`recordTime`)은 다릅니다. `fold`는 둘을 나눠 "그때 무엇을 알고 있었나"를 다시 만듭니다.

```sh
node scripts/epcis.cjs fold --file kits/full/examples/epcis/r7.json --at 2026-12-16T13:10:00+09:00
node scripts/epcis.cjs fold --file kits/full/examples/epcis/r7-review.json --as-of-record-time 2026-12-16T06:00:00Z
node scripts/epcis.cjs trace --file kits/full/examples/epcis/r7-review.json --root https://id.gs1.org/01/09520123456795/10/R7 --as-of-record-time 2026-12-16T06:00:00Z
```

`recordTime`이 없는 사건은 추정하지 않고 빼며 `unknownRecordTime`에 남깁니다. 그래서 저장 시각이 하나도 없는 파일(`r7.json`)에 `--as-of-record-time`을 쓰면 유효 사건이 0건으로 나옵니다. 사건이 없다는 뜻이 아니며, `alerts`에 `UNKNOWN_RECORD_TIME`이 붙습니다. 오류 선언은 선언 시각과 저장 시각(있을 때)이 모두 기준 이전일 때만 적용합니다. 원본 누락은 `absentOriginals`, 오지 않은 대체 사건은 `unresolvedCorrections`에 표시하고, 돌고 도는 정정은 거부합니다. `stateDigest`는 유효 사건 목록의 SHA-256으로, 두 결과가 같은지 비교할 때 씁니다. 원본이나 대체 사건이 빠졌으면 종료 코드 2입니다. DB 이력도 조회에서 읽은 `recordTime`으로 같은 방식을 씁니다.

<a id="dte"></a>
#### UNTP DTE / W3C 증명서 봉투와 가리기

```sh
node scripts/epcis.cjs dte wrap --file kits/full/examples/epcis/r7.json --id https://example.org/credentials/dte-r7 --issuer did:web:example.org --issuer-name "Example Org" > credential.json
node scripts/epcis.cjs dte verify --file credential.json --source kits/full/examples/epcis/r7.json
```

`dte wrap`은 원본 사건을 고치지 않고 `[DigitalTraceabilityEvent, VerifiableCredential]` 봉투의 `credentialSubject` 배열에 넣습니다. 사건이 없는 문서로는 봉투를 만들지 않습니다. 컨텍스트는 W3C VC v2, UNTP 0.8.0, GS1 EPCIS 2.0 순서입니다. GS1의 주소는 문서에 적힌 그대로 담으며, 2.0.0과 2.0.1을 포함해 [문서를 읽을 때 받는 주소](#profile)를 `dte verify`도 모두 받습니다. 문서가 선언한 접두사, 필드의 자료형, 접두사 없이 정의한 이름도 함께 담습니다. 봉투에는 사건만 들어가므로 문서의 머리말(`epcisHeader`)과 사건 밖에 적은 필드는 담기지 않습니다. `dte verify`가 거절할 봉투는 만들지 않습니다([이유](results.md#dte-wrap)). `dte verify --source`는 원본 사건과 비교해 바뀐 곳(`EVENT_MODIFIED`)과, 사건에 쓴 접두사, 자료형, 이름의 뜻이 원본과 다른 곳(`SOURCE_MISMATCH`)을 찾습니다. 머리말은 비교하지 않습니다.

위 예제의 봉투에는 서명이 없어 `notices`에 `UNSIGNED_ENVELOPE`이 나옵니다. 서명은 `dte wrap --sign-key`로 붙이고 `dte verify --verify-key`로 확인합니다. 서명이 있는데 키를 주지 않으면 확인하지 않았다고 알립니다. DID 문서·컨텍스트·키를 인터넷에서 내려받지 않습니다. 키 만들기부터 가리기(`dte mask`, `dte prove`)까지 [서명 안내](signing.md)에 순서대로 있습니다.

<a id="contracts"></a>
#### 동시 출현, 옛 식별자, 조회 범위, 센서 이상

방법의 일부는 생물·천문 자료 서비스(BioQ, AstroQ)에서 착안했습니다. 외부 서비스를 부르지 않습니다.

```sh
node scripts/epcis.cjs contracts lotCooccurrence --file kits/full/examples/epcis/r7.json
node scripts/epcis.cjs contracts identifierRetirementChain --term-group BizStep --term shipping
node scripts/epcis.cjs contracts sensorTraceAnomaly --file kits/full/examples/epcis/cold-chain-series.json --min 2 --max 8  # 종료 코드 2
node scripts/epcis.cjs query --file kits/full/examples/epcis/r7.json --where kits/full/examples/epcis/r7-query.json --disclosure
```

예제 [cold-chain-series.json](../kits/full/examples/epcis/cold-chain-series.json)에는 10분 간격으로 잰 온도 36개가 있고, 13시 10분부터 13시 40분까지 8도를 넘습니다(최고 9.1도). 세 번째 명령은 이 구간을 `LIMIT_EXCEEDED`로 알리고 종료 코드 2로 끝납니다. `--min`과 `--max`를 빼면 통계 신호만 내고 0으로 끝납니다.

- `lotCooccurrence`: 같은 변환(`transformationID`)·집계 묶음 안의 원료·설비·공급사 동시 출현을 `pairs`로, 희귀 조합·혼입 의심(`MIXED_SUPPLIER`)·미매핑 자원(`UNMAPPED_RESOURCE`)을 `anomalies`로 반환합니다. `reviewRequired`는 항상 `true`이고 동시 출현은 인과·오염 증명이 아닙니다.
- `identifierRetirementChain`: 구형 EPC URN→Digital Link, CBV 1.2.2 용어→CBV 2.0 웹 URI, `ErrorDeclaration` 정정 사건 ID→대체 사건 체인을 `steps`로 반환합니다. `transforming`처럼 CBV 2.0에서 제거된 용어, 잘못된 어휘군, 미지원 스킴은 `fail-closed`/`unmapped`이며 자동 적용하지 않습니다.
- `queryWindowDisclosure`: `query --disclosure`와 `trace --disclosure`가 기존 응답 구조를 유지한 채 최상위 `disclosure` 객체를 추가합니다. 적용 필터, 정렬, 시간 창, `eventCountLimit` 절단·생략 수, 경고(`LIMIT_APPLIED` 등)를 기록합니다. 플래그를 생략하면 기존과 바이트 단위로 같은 출력입니다.
- `sensorTraceAnomaly`: `sensorElementList`의 수치 시계열을 z-score 정규화한 슬라이딩 창으로 k-NN 거리(유클리드/DTW)를 계산합니다. `UNIT_GAP`, `TIME_GAP`, `KNN_DISTANCE` 구간을 알리고 표본이 부족하면 `insufficient: true`로 점수를 만들지 않습니다. 이 신호는 물리적 부적합 판정이 아닙니다. 기기 번호가 없는 값, 평균이나 최솟값처럼 요약한 값, 잰 시각이 없는 값은 시계열로 채점하지 않고 `sourceAudit`에 셉니다([센서 출처](sensor-benchmark.md#source-audit)). **제품의 허용 범위를 알면 `--min`과 `--max`를 주세요.** 처음부터 온도가 높았던 출하는 통계만으로는 보이지 않습니다. 범위를 주면 채점하지 않는 값까지 하나하나 견주고 결과를 `limitCheck`에 적습니다([기준 정하기](sensor-benchmark.md#sensor-reference), [종료 코드와 이유](results.md#sensor)).
- `statusBasis`: 제품마다 출하·도착 상태가 무엇에서 나왔는지 적습니다. 직접 스캔한 기록, 수량으로 적은 기록, 공정의 산출, 담은 용기의 기록, 취소된 기록 순으로 근거가 약해집니다. 종료 코드와 이유는 [결과 읽는 법](results.md#review)에 있습니다.

<a id="v080"></a>
#### 소요 시간, 결측 구분, 요약 봉투, 보조 점수

옵션을 준 경우에만 결과에 추가됩니다. 센서 예제는 측정값이 36개인 파일입니다.

```sh
node scripts/epcis.cjs trace --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7 --lead-time
node scripts/epcis.cjs contracts lineageLeadTime --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7
node scripts/epcis.cjs contracts sensorTraceAnomaly --file kits/full/examples/epcis/cold-chain-series.json --classify --score-axes --envelope
node scripts/epcis.cjs contracts lotCooccurrence --file kits/full/examples/epcis/r7.json --adjust --adjust-max-rank-drop 1
node scripts/epcis.cjs fold --file kits/full/examples/epcis/r7.json --content-key-order
node scripts/epcis.cjs query --file kits/full/examples/epcis/r7.json --where kits/full/examples/epcis/r7-query.json --disclosure --budget-milestones --envelope
node scripts/epcis.cjs dte verify --file credential.json --source kits/full/examples/epcis/r7.json --envelope --budget-milestones
```

마지막 명령의 `credential.json`은 [위 절](#dte)에서 만든 파일입니다.

- **`lineageLeadTime` / `trace --lead-time`**: 변환 그룹(`process:`/`event:`)의 기간은 그룹 내 사건의 `[최초 eventTime, 최종 eventTime]`이며 사건이 하나뿐인 변환은 기간 0입니다. 루트 자원에서 출발한 병렬 분기는 `max`, 직렬 구간은 합으로 누적해 `schema: epcis/lineage-lead-time/1.0` 결과(`root`, `complete`, `leadTimeMinutes`, `criticalPath[]`, `parallel{branches,slowestBranch}`, `missing[]`)를 냅니다. `criticalPath[]`는 루트와 루트로 만든 것만 지나갑니다. 단계마다 따로 사 온 부품은 그 단계를 시작할 때 있었던 것으로 보고 경로에 넣지 않습니다. 시점 폴딩에서 보이지 않는 사건(`NOT_YET_RECORDED`·`UNKNOWN_RECORD_TIME`·`absentOriginals`·`unresolvedDetails`)이나 미해결 정정이 있으면 기간을 0이나 추정값으로 채우지 않고 `complete:false`, `leadTimeMinutes:null`로 닫습니다(명시적 `--at`으로 제외된 `AFTER_EVENT_TIME`은 누락으로 보지 않음). 이 값은 기록된 사건 시각의 차이이며 물리적 경과 시간의 계측이 아닙니다.
- **`classify`**: `sensorTraceAnomaly`의 각 이상 항목에 사유 문자열을 바꾸지 않고 `class`만 파생합니다(`TIME_GAP`·`UNIT_GAP`·미채점 `data_gap`, `KNN_DISTANCE` `deviation`). `classification`에 건수 요약이 붙습니다.
- **`envelope: "source-advisory"` (`--envelope`)**: 네 계약과 `dte mask`/`dte verify` 결과를 `schema`(예: `epcis/sensor-trace-anomaly/2.0-source-advisory`), `source`(원본 사건 참조 또는 입력), `advisory`(파생 통계·검증 결과·제안), `summary`(건수와 `sha256:` 지문) 봉투로 분리합니다. 원본 사건은 재작성하지 않으며 `dte verify --source`의 `EVENT_MODIFIED` 탐지는 봉투에서도 `advisory.errors`에 그대로 나타납니다.
- **`budgetMilestones`**: `queryWindowDisclosure`의 `disclosure`와 `dte wrap`/`verify`에 기존 한도 대비 사용량(`{limit, used, ratio, crossed, next}`)을 50/75/90/95% 경계 포함으로 보고합니다. 교차 시 `BUDGET_MILESTONE_50` 같은 경고를 남기지만 반환 건수·절단·종료 코드는 바꾸지 않으며 상태를 저장하지 않습니다.
- **`scoreAxes` (`--score-axes`)**: `score`는 기존 `kth/median(kth)`이며, `z=(S−m(L))/(0.5·m(L))`는 같은 호출의 채점 창 또는 `calibration` 입력에 `(L, kthDistance)` 표본이 20건 이상·길이 구간 2개 이상일 때만 구간 중앙값 선형 보간으로 계산합니다. 조건을 못 채우면 `z:null`, `band:"unknown"`, `m:null`로 두고 값을 지어내지 않습니다. `scoreBands {high, medium}`를 명시하고 보정된 경우에만 `score+z` 합으로 3단계 밴드를 매기며, 미설정 시 `uncalibrated`입니다. 순위 불일치는 `scoreAxes.disagreement`와 `rankScore`/`rankZ`로만 보고하며 기본 경보·순서는 바꾸지 않습니다. 단백질 도메인 상수(20/12 등)는 이식하지 않았습니다.
- **`lotCooccurrence adjust` (`--adjust`)**: 기본 꺼짐. 켜면 기존 동시 출현 쌍을 Jaccard 링크 강도로 보고, `a`·`b` 각각의 상위 `maxNeighbors` 이웃에 함께 들어 있는 제3 자원 `c`를 경유한 `A → C → B` 후보의 경로 강도를 `min(w(a,c), w(c,b))`로 계산해 상위 `maxWays` 경로를 투표합니다. `adj=(1−voteWeight)·base+voteWeight·voteShare`이며 순위 하락이 `maxRankDrop`을 넘거나 점수 하락이 `maxScoreDropRatio·max(base)`를 넘으면 조정을 버리고 기존 값을 씁니다(`guardBlocked`). 기존 `pairs`·`anomalies`는 조정 켜짐/꺼짐에서 동일하고 새 `viaProposals`·`adjust` 블록만 추가됩니다. `TRANSITIVE_CAVEAT`: 2-hop 경유 동시 출현은 후보 순위 제안일 뿐 인과·오염의 증거가 아닙니다.
- **`contentKeyOrder` (`--content-key-order`)**: `eventID`를 제외한 사건 내용의 정규 JSON SHA-256(`contentKey`)으로 같은 시각의 동률을 정리합니다. `foldState`는 `stateDigest`도 `eventTime`+`contentKey` 목록으로 계산해, 같은 내용에 `eventID`만 새로 발급해도 정렬 순서·점수·구간·사유·`stateDigest`가 유지됩니다. `effectiveEventIDs` 같은 식별자 목록은 실제 `eventID`를 그대로 담습니다.
- **벤치마크**: `hygiene`·`errorAsZero`/`scoreable`·`leakageAudit`(외부 입력 시)·`scoreAxes` 관찰·`truncationMonotonicity` 블록과 `knn-score-z` 비교 메서드는 [센서 벤치마크 안내](sensor-benchmark.md)에 정리했습니다. 중앙값 정규화가 호출 범위에 의존하므로 부분 창 결과는 전체 창 결과의 접두사가 아니며, 합성 수치는 현장 성능·GS1 인증·제품 적합성 판정이 아닙니다.

#### v0.9.0 센서 공백과 구간별 채점

`TIME_GAP`을 넘는 창은 제외합니다. 정규화, 거리 이웃 탐색과 경보 병합을 연속 구간 안에서 수행합니다. `series[].gapAudit`과 `segments`로 남은 창과 실제 채점된 창을 확인하세요. [공백 판단 및 재현 방법](sensor-benchmark.md#time-gaps)과 [측정 단위 검사](cbv.md#unit-table)를 함께 확인할 수 있습니다.

<a id="scope"></a>

## 6. 실측 범위

| 시험 | 확인한 결과 |
|---|---|
| R7 정순·역순, 일부·전체 해체, 지연 도착 | 생산 2개, 출하 1개, 최종 팔레트 잔량 0개를 재현했습니다. 해체 기록이 늦으면 2개를 후보로 잡습니다. |
| 수량·재투입·시간 경계 | 2 kg과 1.8 + 0.2 kg을 비교했습니다. 순환과 합류 경로에서 한 시리얼을 한 번만 세고 출하와 같은 시각의 탈거를 반영했습니다. |
| 재전송·정정·부정 입력 | 충돌과 순환 정정을 막고 원본·오류 선언·대체 사건을 분리했습니다. 잘못된 SSCC와 센서 시각도 별도로 검사했습니다. |
| 조회 전용 로그인 | 임시 조회 계정으로 원료 질의·출하 추적과 수집 거부를 확인합니다. 검증 스크립트가 만드는 임시 로그인은 5분 뒤 암호가 만료되며 시험 직후 삭제합니다. |
| 로컬 API | 동시 수집, 202 접수 후 최종 상태, 두 오류 정책, 조회 등록과 삭제, 같은 페이지 재요청, 만료, 다른 공장과 읽기 권한을 검사했습니다. |
| 설치·이전 | 빈 DB와 공개 v0.1.0·v0.2.0·v0.3.0에서 PG 17 이전과 실패 시 롤백을 시험했습니다. |

[검증 명령](../README.md#commands)과 [표준 근거](references.md)를 참고하세요. `verify-standards.py --download`는 공개 스키마·사전·온톨로지 등 6개를 받아 지문을 확인합니다. `--examples`를 더하면 GS1 예제 47개와 SHACL 파일도 받아 확인합니다. 로컬 파일은 보내지 않습니다. `python -m pip install -r test/requirements.txt`로 URI와 날짜 형식 검사 의존성까지 설치하세요. 오프라인 실행은 동일한 파일을 스크립트의 `REFERENCES` 이름대로 저장한 뒤 `--local <폴더>`로 실행합니다.

**운영 전에는** 거래처별 필드 공개 범위, 위임 인증, 전송 암호화, 작업 큐 복구, 동시성·성능·백업 복구를 실제 환경에서 시험해야 합니다. 이 도구는 외부 거래처 전송, WebSocket·웹훅 구독, SOAP, XML 읽기와 변환, 마스터데이터 교환과 GS1 적합성 인증을 제공하지 않습니다. [대신 쓸 도구](../README.md#scope)를 README에 적었습니다. 전체 JSON Schema·SHACL 검사와 현장별 필수 데이터 검사는 외부 교환 절차에 포함하세요. **서명은 여러분이 준 공개키로 오프라인에서 확인합니다**([사용법](signing.md)). 그 키가 누구 것인지 DID 문서나 폐지 목록에서 찾지 않으며, 회사 코드 등기도 조회하지 않습니다. 값을 숨긴 채 조건만 증명하는 영지식 증명도 없습니다. 관련 자료는 [참고문헌](references.md)에 정리했습니다.


## 빠진 기록 찾기와 GS1 원본 파일로 하는 검사

`contracts expectedEventCoverage --manifest coverage.json --file capture.json`은 있어야 할 사건을 적은 목록과 문서를 대조합니다. 목록에는 공장, 로트, 사건 유형, 업무 단계, 기간, 건수를 적습니다. 읽지 못해 알 수 없는 것은 빠졌다고 하지 않고 이유를 따로 적습니다. [기록 완전성 안내](expected-event-coverage.md)

GS1이 공개한 JSON Schema와 SHACL 파일로 따로 검사하는 [파이썬 프로그램](shacl-diagnostic.md)도 있습니다. 선택 사항이며 `validate`나 GS1 인증을 대신하지 않습니다.

<a id="reconcile"></a>
## 두 벌의 기록 견주기

거래처와 우리가 함께 가진 기록이나, 어제와 오늘 저장소에서 내보낸 기록을 사건 하나하나 견줍니다. 적는 방법만 다른 것과 내용이 다른 것을 갈라 보여 줍니다.

<!-- verify-docs: skip needs the documents of two partners -->
```sh
node scripts/epcis.cjs contracts partnerReconcile --left partner-a.json --right partner-b.json --fail-on-review
```

```sh
node scripts/epcis.cjs contracts snapshotRevisit --before kits/full/examples/epcis/r7.json --after kits/full/examples/epcis/r7.json --after kits/full/examples/epcis/r7-correction.json --fail-on-review
```

**번호(`eventID`)가 같은 사건끼리 견줍니다.** 같은 사건을 두 곳이 나눠 가졌을 때 쓰세요. 우리 회사의 출하와 거래처의 입고는 서로 다른 사건이라 짝이 되지 않습니다. 출하와 입고를 이어 보려면 두 문서를 함께 `trace`에 넣습니다. 번호가 없는 사건은 내용이 똑같을 때만 짝이 됩니다.

둘째 명령은 예제 문서를 어제 것으로, 거기에 정정 문서를 더한 것을 오늘 것으로 견줍니다. 사건 하나가 취소되고 대신할 사건이 하나 생겼으므로 `matched` 7건, `explainedDifferences` 1건, `appeared` 1건이 나오고 0으로 끝납니다.

| 결과 | 담긴 것 |
|---|---|
| `matched` | 양쪽이 같은 말을 하는 사건입니다. 글자까지 같으면 `exact`, 적는 방법만 다르면 `explained`입니다. |
| `explainedDifferences` | 까닭을 아는 차이와 그 까닭입니다. 번호를 URN과 주소로 다르게 적은 것, 같은 양을 다른 단위로 적은 것, 허용 범위 안의 시각 차이, 한쪽이 취소한 사건이 들어갑니다. |
| `unexplainedConflicts` | 번호는 같은데 내용이 다른 사건입니다. `differences`에 필드마다 양쪽의 값이 있습니다(사건마다 10개까지). |
| `appeared`, `vanished` | 한쪽에만 있는 사건입니다. `appeared`는 오른쪽이나 나중 것에만, `vanished`는 왼쪽이나 이전 것에만 있습니다. |
| `withdrawnOnBoth` | 양쪽이 모두 취소한 사건입니다. |
| `catalogRelationship` | 지금 쓰는 사건 번호의 관계입니다. `equal`은 같음, `subset`은 왼쪽(이전) 것이 오른쪽(나중)에 모두 있음, `superset`은 그 반대, `disjoint`는 겹치지 않음입니다. `overlapping`은 일부만 겹치거나 내용이 어긋난 사건이 있다는 뜻입니다. |
| `checked` | 점검마다의 결과입니다. 볼 것이 없던 점검은 `skipped`입니다. |

어디까지 같다고 볼지는 두 옵션으로 정합니다.

- `--clock-skew-sec 60`: 이 초 안의 시각 차이는 시계가 어긋난 것으로 봅니다. 그 안이라도 같은 물건에 관한 두 사건이나, 물건을 적지 않은 같은 기기나 장소의 두 측정이 양쪽에서 순서가 다르면 `EVENT_ORDER_EXCHANGED`로 알립니다. 순서가 다르면 추적이 물건을 다른 곳에 두기 때문입니다. 물건을 로트나 일련번호 없이 품목의 번호로만 적었으면 순서는 견주지 않습니다.
- `--unit-tolerance 0.001`: 단위를 맞춘 뒤 양의 0.1%까지는 같은 것으로 봅니다. 개수는 하나라도 다르면 다른 것입니다. 온도는 섭씨로 바꿔 견주며, 1도보다 0에 가까운 온도에서는 1도의 0.1%까지입니다.

저장소가 받은 시각(`recordTime`)은 저장소마다 다르므로 견주지 않습니다.

`partnerReconcile`은 내용이 어긋난 사건 말고도 한쪽에만 있는 사건과, 한쪽이 취소했는데 다른 쪽이 아직 쓰는 사건을 알립니다. `snapshotRevisit`은 새로 생기거나 새로 취소한 사건은 알리지 않고, 취소 기록 없이 사라지거나 되살아난 사건을 알립니다. `--fail-on-review`를 주면 확인할 것이 있을 때 2로 끝납니다. 한쪽에 사건이 하나도 없으면 견줄 수 없으므로 3으로 끝납니다. 이유와 할 일은 [결과 읽는 법](results.md#reconcile)에 있습니다.

- **보존·카디널리티 감사 (`--audit-resolution`, v0.20.0)**: `partnerReconcile`과 `snapshotRevisit`에 `--audit-resolution`을 붙이면 `resolutionAudit` 블록이 추가됩니다. 양쪽 원시 사건이 누락 없이 분류되었는지 검증하는 보존 항등식(`allSidesConserved`, `partitionComplete`), 동일 이름공간 내 서로 다른 원시 표기·한정자가 하나의 정규 키로 충돌하는 N:1 모호성(`IDENTIFIER_CARDINALITY_AMBIGUOUS`), 4방향 근거 요약(`supported`/`refuted`/`inconclusive`/`conflict`), 그리고 오프라인 대조가 답하지 않는 경계(`notAnswered`)를 함께 보고합니다.

<a id="mass-balance"></a>
### 변환 질량수지 보존 게이트 (`massBalanceAudit`, v0.20.0)

`contracts massBalanceAudit`는 유효한 `TransformationEvent`(같은 `transformationID` 묶음 포함)의 투입 합계와 산출 합계를 결정론적으로 대조합니다. 누락된 수량이나 공정 손실을 자동으로 추정·보정하지 않습니다.

```sh
node scripts/epcis.cjs contracts massBalanceAudit --file kits/full/examples/epcis/r7.json
```

- `--tolerance <분율>`: 허용 가능한 계통 오차 상한(0..0.5, 기본 0). 산출이 투입×(1+허용오차)를 넘으면 `MASS_BALANCE_EXCEEDS_INPUT`(`verdict: "conflict"`)을 알립니다.
- `--min-yield <분율>`: 최소 수율 하한(0..1]. 산출/투입 비율이 그보다 낮으면 `MASS_BALANCE_YIELD_LOW`(`verdict: "yield_low"`)을 알립니다.
- `--convert-units`: `GRM`↔`KGM`처럼 QUDT 표에 정의된 같은 차원의 물리 단위를 환산해 합산합니다. 일련번호 개수와 물리 단위(kg 등)는 섞어 환산하지 않고 `MASS_BALANCE_UNCOMPARABLE`로 보류합니다.
- `--fail-on-review`: 알림이 있으면 종료 코드 2로 끝납니다. 결과에는 4방향 `evidenceSummary`와 물리적 계량 정확도·미기록 스크랩을 배제한 `notAnswered` 경계가 포함됩니다.

### 분할 인도 수량 누적 (`--handover --allow-split-handover`, v0.20.0)

기본 `--handover`는 같은 거래 번호·로트·단위에 출하 또는 입고 스캔이 둘 이상이면 중복 스캔일 가능성을 배제할 수 없어 `MULTIPLE_SCANS`로 보류합니다. 한 주문을 여러 차량·회차로 나눠 출하·입고하는 현장에서 명시적으로 누적 확인하려면 `trace`나 `contracts statusBasis`에 `--handover --allow-split-handover`를 함께 줍니다. 같은 포장 사건을 공유하거나 60초 이내에 같은 장소·업무 단계·수량으로 반복된 스캔은 중복 의심(`DUPLICATE_SCAN_SUSPECTED`)으로 합산하지 않고 차단합니다.

<a id="null-control"></a>
### 우연히 함께 나온 짝 가려내기

`lotCooccurrence`는 함께 나온 짝을 모두 늘어놓습니다. 기록이 많으면 아무 관계가 없어도 여러 번 함께 나오는 짝이 생깁니다. `--null-control`은 그 짝이 우연보다 자주 함께 나왔는지 견줍니다.

```sh
node scripts/epcis.cjs contracts lotCooccurrence --file kits/full/examples/epcis/r7.json --null-control --seed 42 --min-independent-runs 3
```

먼저 한 작업을 여러 사건으로 적었어도 한 번으로 세도록 사건을 묶습니다.

- 변환은 하나가 한 번입니다. 같은 로트를 만든 변환이 여럿이면 합쳐서 한 번입니다.
- 다른 사건은 같은 작업 지시나 출하·입고 문서, 같은 로트, 같은 팔레트에 관한 것끼리 한 번입니다. 로트 번호만 적은 출하 100건이 로트 8개에서 나왔으면 8번입니다. 출하를 하나씩 세려면 출하 문서 번호(`desadv`)나 출하마다 다른 팔레트 번호가 있어야 합니다.
- 구매 주문, 트럭, 돌려쓰는 상자가 같은 것은 묶지 않습니다. 물건을 적지 않은 센서 기록은 같은 장소끼리 한 번입니다.

그다음 원료, 설비, 공급사를 작업 사이에서 무작위로 바꿔 놓기를 200번(`--permutations`) 되풀이해, 그만큼 강한 짝이 우연히 나오는 비율을 셉니다. 한 작업에 원료가 여럿이면 같은 품목의 로트끼리 바꿉니다. 같은 `--seed`는 같은 답을 냅니다.

| `pairReadiness` | 뜻 |
|---|---|
| `no_claim` | 한 사건, 한 번의 작업이나 한 문서에서만 함께 나왔습니다. 아무 말도 할 수 없습니다. |
| `preliminary` | 두 번 이상이지만 `--min-independent-runs`(기본 3)보다 적습니다. |
| `corroborated` | 그 수 이상의 작업에서 함께 나왔습니다. 이것만으로는 우연인지 알 수 없습니다. |

**신호로 볼 것은 `disproportionalitySignal`이 `true`인 짝입니다.** `corroborated`이면서 `adjustedPValue`가 0.05 이하인 짝입니다. 이 값은 견준 짝을 모두 함께 따지므로, 아무 관계가 없는 자료라면 100벌 가운데 많아야 5벌쯤에서 신호가 나옵니다. 만들어 낸 자료 여섯 가지로 600벌씩 재니 1%에서 4%였습니다. `empiricalPValue`는 짝 하나만 본 값이라, 짝이 많으면 우연히 작은 값이 여럿 나옵니다.

신호도 원인이나 오염의 증거는 아닙니다. 늘 같은 설비를 쓰는 공정은 다른 까닭 없이도 자주 함께 나옵니다. **두 원료의 로트를 매주 새것으로 바꿔 쓰는 공장에서는 같은 주에 쓴 두 로트가 신호로 나옵니다.** 이런 자료에서는 원료와 원료의 신호를 빼고 원료와 설비의 신호를 보세요.

위 예제는 작업이 적어 견줄 짝이 없으므로 `NULL_CONTROL_NOT_POSSIBLE`로 알립니다. 이때 신호가 0건인 것은 관계가 없다는 뜻이 아닙니다. 여러 파일을 주면 한 파일에서만 함께 나온 짝은 신호로 세지 않습니다. 우연으로 보기 어려운 짝이면 `SIGNAL_IN_ONE_DOCUMENT_ONLY`로 알리니, 긴 기록을 나눠 낸 파일이라면 그 짝도 보세요. 이 명령은 알릴 것이 있어도 0으로 끝납니다.

<a id="prov-json"></a>
### 결과를 PROV-JSON으로 내보내기

`validationReceipt`, `judgmentProfile`, `partnerReconcile`, `snapshotRevisit`에 `--format prov-json`을 주면 어느 문서로 언제 무엇이 만든 결과인지를 [PROV-JSON](https://www.w3.org/submissions/prov-json/)으로 적습니다. 다른 도구가 만든 출처 기록과 합칠 때 쓰세요.

```sh
node scripts/epcis.cjs contracts validationReceipt --file kits/full/examples/epcis/r7.json --format prov-json
```

- 결과 전체는 결과 엔티티의 `prov:value`에 글자로 들어 있습니다. 읽어서 `JSON.parse`하면 옵션 없이 낸 결과와 같습니다. `tool:digest`는 그 결과의 해시입니다.
- 같은 문서는 어느 기록에서나 이름이 같습니다. 여러 기록을 합치면 같은 문서에서 나온 결과가 한 문서로 이어집니다.
- PROV-JSON은 2013년에 W3C에 제출된 형식이고 W3C 권고안은 아닙니다. 필드의 뜻은 권고안인 [PROV-DM](https://www.w3.org/TR/prov-dm/)에 있습니다. 확인한 것은 [참고문헌](references.md#evidence-v0170)에 적었습니다.
- v0.21.0부터 `sensorTraceAnomaly --format prov-json`도 지원하며, `sensorMetadata`/`sensorReport`의 기기(`deviceID`)와 교정·처리 메타데이터를 `prov:Agent`/`prov:Entity`로 함께 기록합니다.

<a id="challenge"></a>
### 비신뢰 내보내기 챌린지 검증과 다중 검증기 교차 행렬 (v0.21.0)

거래처가 보낸 검증 기록(receipt)과 문서를 검증자 측이 먼저 고정한 규칙·파일·가정 허용 목록과 대조하고, 독립 검증기 보고서(Python SHACL, PostgreSQL 17 재현 등)의 합의와 쿼럼을 점검합니다.

```sh
node scripts/epcis.cjs contracts createChallenge --id https://example.org/challenges/r7-check --profile compatible > challenge.json
node scripts/epcis.cjs contracts validationReceipt --file kits/full/examples/epcis/r7.json --profile compatible > receipt-r7.json
node scripts/epcis.cjs contracts verifyChallenge --challenge challenge.json --receipt receipt-r7.json --file kits/full/examples/epcis/r7.json
```

- **`createChallenge`**: 현재 `RULE_FILES` 해시(`pinnedRuleset`), 선택적 `--packing-rules`·`--shacl-shapes`·`--context-allowlist` 해시, 명시적 `--permit-assumption` 허용 목록과 허용오차 상한(`--max-clock-skew-ms`, `--max-unit-tolerance`, `--max-mass-tolerance`), 필수 검증기 목록(`--require-verifier`, `--quorum`)을 봉인(`specDigest`)합니다.
- **`verifyChallenge`**: 챌린지 봉인 위조(`CHALLENGE_SEAL_MISMATCH`), 규칙 드리프트(`RULESET_DRIFT`), 핀 파일 불일치(`PINNED_FILE_MISMATCH`), 미허용 완화(`UNPERMITTED_ASSUMPTION`), 상한 초과(`ASSUMPTION_CAP_EXCEEDED`), 검증기 불일치(`VERIFIER_DISAGREEMENT`)를 종료 코드 `2`로 차단하고, 필수 외부 보고서 누락 시 미완료(`complete: false`, 종료 코드 `3`)로 보고합니다. 결과에는 항상 `semanticBoundary.notAnswered`(실물 이동·규제 인증·교정 진위·원장 외 누락은 답하지 않음)가 포함됩니다.

<a id="resilience"></a>
### 이중시점 미래 섭동 누수 검증과 단일 사건 삭제 회복력 감사 (v0.21.0)

기준 시점 이후에 들어온 사건이나 오류 선언이 과거 시점 상태(`foldState`)에 누수되지 않는지 증명하고, 개별 사건 하나가 누락될 때 추적 결과가 무너지는 단일 장애점(`SINGLE_POINT_OF_FAILURE`)을 찾습니다.

```sh
node scripts/epcis.cjs fold --file kits/full/examples/epcis/r7.json --at 2026-12-16T13:10:00+09:00 --verify-leak-free
node scripts/epcis.cjs contracts resilienceAudit --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7
```

- **`fold --verify-leak-free`**: `--at` 또는 `--as-of-record-time` 기준 이후 시각의 합성 `ObjectEvent`, `TransformationEvent`, `ErrorDeclaration`을 주입해 다시 접었을 때 `stateDigest`와 `effectiveEventIDs`가 바이트 단위로 불변인지(`leakFree: true`) 확인합니다. 누수가 발견되면 종료 코드 `2`로 끝납니다.
- **`contracts resilienceAudit`**: 유효 사건을 하나씩 제거(leave-one-out)하며 `shippedLost`, `producedLost`, `degradationRatio`, `resilienceScore`를 산출하고 병목 사건을 순위화합니다. `--at`/`--as-of-record-time`과 `--verify-leak-free`를 함께 주면 미래 섭동 누수 검증도 같이 실행합니다.

<a id="ocel2"></a>
### OCEL 2.0 JSON 내보내기와 구조 건강 린터 (v0.21.0)

로컬 EPCIS 2.0 이력을 표준 [OCEL 2.0](https://www.ocel-standard.org/) JSON으로 결정론적 투영하고, OCEL 2.0 로그 파일의 구조 무결성을 오프라인 점검합니다.

```sh
node scripts/epcis.cjs contracts exportOcel2 --file kits/full/examples/epcis/r7.json > r7.ocel.json
node scripts/epcis.cjs contracts auditOcel2 --file r7.ocel.json
```

- **`exportOcel2`**: `objectTypes`, `eventTypes`, `objects`(시계열 속성 스냅샷 및 `AggregationEvent`/`AssociationEvent`/`TransformationEvent`에서 파생한 O2O 관계), `events`(의미 한정자 포함 E2O 관계)를 생성합니다. `--at`, `--as-of-record-time`, `--include-retracted`를 지원합니다.
- **`auditOcel2`**: 중복 ID·유형, 미선언 유형·속성, 고아 E2O/O2O 참조, O2O 자기 참조 및 방향성 순환(`O2O_CYCLE`), 잘못되거나 비단조적인 타임스탬프, 빈 E2O 관계를 검사합니다. 구조 오류 시 종료 코드 `2`, 빈 로그 시 `3`입니다.

<a id="partition-cutover"></a>
### PostgreSQL 17 파티션 타일링 컷오버 증명·CBV 2.1 해시 대조·완전성 센서스 (v0.21.0)

- **`contracts partitionCutoverAudit --manifest partitions.json`**: 라이브 DB 접속이나 스키마 변경 없이 파티션 인벤토리 JSON(`epcis/partition-inventory/1.0`)에서 구간 무공백·무중복 타일링(`chunkRangesTileDomain`), `DEFAULT` 파티션 0행(`defaultPartitionEmpty`), 파티션별 `sourceRows === targetRows` 및 선택적 체크섬 일치, `flipOk`·`flipBasis`, 그리고 선택적 `priorSnapshot` 증분 델타를 오프라인 검증합니다. 조건을 하나라도 어기면 종료 코드 `2`입니다.
- **`hash --cbv-version 2.0|2.1|compare`**: 기본 CBV 2.0 해시(`hash.cjs`)를 바꾸지 않고 `--cbv-version 2.1` 또는 `--cbv-version compare`로 `openepcis-event-hash-generator` `CbvBehavior` 기준 CBV 2.1 초안 정규화 차이(`inline_user_extensions`, `sensor_element_list_wrapper`, `expanded_curie`)를 비교합니다.
- **`statusBasis --completeness-census` & `expectedEventCoverage --completeness-census`**: 6단계 근거 층위 비율(`basisShares`), 직접/추론 운영 상태 분해, 상태별 비율 및 공장·업무 단계 롤업과 `--prior-report` 증분 델타를 옵트인으로 추가합니다.

```sh
node scripts/epcis.cjs hash --file kits/full/examples/epcis/r7.json --index 5 --cbv-version compare
node scripts/epcis.cjs contracts statusBasis --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7 --completeness-census
```

상세 출처와 한계는 [참고문헌](references.md#evidence-v0210)에 있습니다.
