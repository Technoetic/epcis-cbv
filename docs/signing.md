# 서명, 투명성 로그, 식별자 가리기

거래처에 넘긴 파일이 그대로인지, 누가 보냈는지 확인할 때 씁니다. 모두 선택 기능이고 인터넷 연결 없이 동작합니다. 어휘 검사나 출하 추적에는 필요하지 않습니다.

| 하려는 일 | 쓰는 것 |
|---|---|
| 보낸 파일이 바뀌지 않았음을 확인하게 하기 | [서명](#sign) |
| 증명서가 폐기·정지되지 않았는지 오프라인으로 확인하기 | [폐기 목록](#status-list) |
| 기록을 나중에 끼워 넣거나 지우지 않았음을 보이기 | [투명성 로그](#log) |
| 로트·일련번호를 숨긴 채 사건만 넘기기 | [가리기](#mask) |
| 서명을 유지한 채 일부 필드만 빼고 넘기기 | [일부만 보여 주기](#sd-jwt) |

명령은 플러그인 루트에서 실행합니다. **Windows PowerShell 5.1에서는 `>` 대신 [Out-File로 저장](results.md#save)하세요.** 예제의 `did:web:example.org`는 여러분 회사의 식별자로 바꿉니다.

<a id="keys"></a>
## 1. 키 만들기

Node.js만 있으면 됩니다. 다음 한 줄은 PowerShell과 sh에서 그대로 동작합니다. 저장소 밖의 `my-keys` 폴더에 파일 두 개를 만들고, 같은 이름의 파일이 있으면 덮어쓰지 않고 멈춥니다.

```sh
node -e "const c=require('node:crypto'),f=require('node:fs'),d='../my-keys/',k=c.generateKeyPairSync('ed25519');f.mkdirSync(d,{recursive:true});f.writeFileSync(d+'signing-key.pem',k.privateKey.export({type:'pkcs8',format:'pem'}),{flag:'wx',mode:0o600});f.writeFileSync(d+'signing-key.pub.pem',k.publicKey.export({type:'spki',format:'pem'}),{flag:'wx'})"
```

| 파일 | 다루는 법 |
|---|---|
| `signing-key.pem` (개인키) | **아무에게도 주지 않습니다.** 이 파일을 가진 사람은 여러분 이름으로 서명할 수 있습니다. 저장소, 메신저, 공유 폴더에 올리지 마세요. Windows에서는 폴더의 접근 권한을 담당자로 제한합니다. |
| `signing-key.pub.pem` (공개키) | 확인할 사람에게 줍니다. 받는 쪽이 진짜 여러분의 키인지 알 수 있도록 파일을 보낸 메일이 아닌 다른 길(전화, 계약서, 회사 웹사이트)로 한 번 더 확인하게 하세요. |

키는 Ed25519이고 PEM과 JWK 형식을 읽습니다. 개인키를 잃어버렸거나 새어 나갔다면 새 키를 만들고 거래처에 옛 공개키를 쓰지 말라고 알리세요. 이 도구에는 키 폐지 목록이 없습니다.

<a id="sign"></a>
## 2. 서명하기

`--verification-method`에는 어떤 키로 서명했는지 가리키는 주소를 적습니다. 회사 식별자 뒤에 `#키이름`을 붙이는 방식이 보통입니다.

```sh
node scripts/epcis.cjs dte wrap --file kits/full/examples/epcis/r7.json --id https://example.org/credentials/dte-r7 --issuer did:web:example.org --issuer-name "Example Org" --valid-from 2026-12-26T00:00:00Z --valid-until 2036-12-26T00:00:00Z --sign-key ../my-keys/signing-key.pem --verification-method did:web:example.org#key-1 > dte.json
node scripts/epcis.cjs contracts signArtifact --file kits/full/examples/epcis/r7.json --sign-key ../my-keys/signing-key.pem --verification-method did:web:example.org#key-1 > r7-signed.json
node scripts/epcis.cjs contracts validationReceipt --file kits/full/examples/epcis/r7.json --sign-key ../my-keys/signing-key.pem --verification-method did:web:example.org#key-1 > receipt-signed.json
node scripts/epcis.cjs contracts judgmentProfile --file kits/full/examples/epcis/r7.json --root https://id.gs1.org/01/09520123456795/10/R7 --profile baseline --sign-key ../my-keys/signing-key.pem --verification-method did:web:example.org#key-1 > judgment-signed.json
```

| 명령 | 서명하는 것 |
|---|---|
| `dte wrap` | 사건 문서를 UNTP DTE(W3C 검증 가능한 증명서) 봉투에 담아 서명합니다. 발행자와 유효 기간이 함께 들어갑니다. 거래처에 보낼 때 씁니다. |
| `contracts signArtifact` | JSON 객체 하나에 서명을 붙입니다. 목록(`[...]`)은 `{"items": [...]}`처럼 객체의 필드에 넣어 주세요. |
| `contracts validationReceipt` | [검증 기록(receipt)](cbv.md#receipt)에 서명합니다. `cbv validate --receipt`는 서명 옵션을 받지 않습니다. |
| `contracts judgmentProfile` | [영향 범위 판정](cbv.md#weighted-lineage)에 서명합니다. |

서명 시각은 기본으로 지금이며 `--created`로 바꿀 수 있습니다. 용도는 `--proof-purpose`로 적고 기본은 `assertionMethod`입니다. 서명 시각은 서명한 사람이 적은 값입니다. 제3자가 확인한 시각이 아닙니다.

<a id="verify"></a>
## 3. 서명 확인하기

받은 쪽은 공개키를 `--verify-key`로 줍니다. 주지 않으면 서명을 확인하지 않습니다.

```sh
node scripts/epcis.cjs dte verify --file dte.json --source kits/full/examples/epcis/r7.json --verify-key ../my-keys/signing-key.pub.pem
node scripts/epcis.cjs contracts verifyArtifact --file r7-signed.json --verify-key ../my-keys/signing-key.pub.pem
node scripts/epcis.cjs contracts verifyReceipt --receipt receipt-signed.json --file kits/full/examples/epcis/r7.json --verify-key ../my-keys/signing-key.pub.pem
node scripts/epcis.cjs contracts judgmentStaleness --judgment judgment-signed.json --file kits/full/examples/epcis/r7.json --verify-key ../my-keys/signing-key.pub.pem
```

**누구의 키인지는 여러분이 말해야 합니다.** 서명이 맞다는 것은 그 공개키의 짝으로 서명했다는 뜻일 뿐입니다. `--key-owner`에 그 키의 주인을 적으면 봉투의 발행자와 같은지까지 확인합니다. 자동화에서는 `--require-authenticated`를 함께 쓰세요. 하나라도 부족하면 종료 코드 2로 끝납니다.

```sh
node scripts/epcis.cjs dte verify --file dte.json --source kits/full/examples/epcis/r7.json --verify-key ../my-keys/signing-key.pub.pem --key-owner did:web:example.org --require-authenticated
node scripts/epcis.cjs dte verify --file dte.json --verify-key ../my-keys/signing-key.pub.pem --key-owner did:web:example.org --at 2040-01-01T00:00:00Z  # 종료 코드 2
```

둘째 명령은 유효 기간이 지난 시각을 기준으로 확인한 예입니다. `--at`을 빼면 지금 시각을 씁니다.

| 결과 필드 | 값 | 뜻 |
|---|---|---|
| `signature` | `verified` / `invalid` / `not-checked` / `absent` | 준 공개키와 맞음 / 맞지 않음 / 키를 주지 않아 확인 안 함 / 서명이 없음 |
| `validity.status` | `current` / `expired` / `not-yet-valid` / `not-stated` / `not-understood` | 유효 기간 안 / 지남 / 아직 시작 전 / 기간이 적혀 있지 않음 / 적힌 시각을 읽을 수 없음 |
| `signer` | `matches-issuer` / `differs-from-issuer` | 키의 주인이 발행자와 같음 / 다름 |
| | `matches-key-owner` / `differs-from-key-owner` | 발행자가 적혀 있지 않은 파일에서, 서명에 적힌 키가 말한 주인의 것임 / 아님 |
| | `not-stated-by-caller` / `not-established` | `--key-owner`를 주지 않음 / 서명이 맞지 않아 말할 수 없음 |
| `content` | `matches` / `differs` / `partial` / `not-checked` | `--source`나 `--file`로 준 원본과 같음 / 다름 / 일부만 확인함(원본 사건이 봉투에 다 들어 있지 않거나, v0.10.0 검증 기록이거나, v0.14.1까지 가린 검증 기록) / 원본을 주지 않음. 확장 필드의 이름이 같아도 접두사(`ext` 등)가 가리키는 주소가 다르면 `differs`입니다. |
| `authenticated` | `true` / `false` | 서명이 맞고, 유효 기간 안이고(기간이 없으면 알림을 남김), 키의 주인이 발행자와 같을 때만 `true`입니다. 아래 표의 `CONTEXT_ADDED_AFTER_SIGNING`이나 `CREDENTIAL_STATUS_NOT_CHECKED`가 있으면 `false`입니다. |

| 상황 | `reason` | 종료 코드 |
|---|---|---:|
| 서명은 맞는데 `--key-owner`를 주지 않음 | `KEY_OWNER_NOT_STATED` | 0, 검토 필요 |
| 키의 주인과 발행자가 다름 | `SIGNER_NOT_ISSUER` | 2 |
| 서명이 맞지 않거나 기간이 지남 | `errors`에 표시 | 2 |
| 서명은 있는데 키를 주지 않음 | `SIGNATURE_NOT_CHECKED` | 0, 검토 필요 |
| 서명한 뒤에 누군가 `@context`를 덧붙임 | `CONTEXT_ADDED_AFTER_SIGNING` | 0, 검토 필요 |
| 폐지 목록 주소(`credentialStatus`)가 있는데 확인하지 않음 | `CREDENTIAL_STATUS_NOT_CHECKED` | 0, 검토 필요 |
| 검증 기록에 적힌 판정이 불합격 | `RECORDED_VERDICT_FAILED` | 0, 검토 필요 |
| 검증 기록이 사건이 없는 문서에 관한 것 | `RECORDED_VERDICT_EMPTY` | 0, 검토 필요 |
| 검증 기록을 원본과 비교하지도, 서명을 확인하지도 못함 | `RECEIPT_NOT_CONFIRMED` | 0, 검토 필요 |
| 가린 검증 기록을 둘러싼 보고서를 비밀값 없이 확인함 | `REPORT_NOT_COMPARED` | 0, 검토 필요 |
| 판정에 적힌 숫자가 원본으로 다시 계산한 값과 다름 | `JUDGMENT_CONTENTS_DIFFER` | 2 |
| 서명을 확인하지 못한 판정을 다시 계산하지도 못함 | `JUDGMENT_NOT_RECALCULATED` | 검토 필요, 코드는 `status`를 따름 |
| 판정이 기본 프로파일의 이름을 쓰는데 결정이 다름 | `PROFILE_NAME_TAKEN` | 검토 필요, 코드는 `status`를 따름 |

`KEY_OWNER_NOT_STATED`, `SIGNATURE_NOT_CHECKED`, `CONTEXT_ADDED_AFTER_SIGNING`, `CREDENTIAL_STATUS_NOT_CHECKED`, `RECEIPT_NOT_CONFIRMED`, `REPORT_NOT_COMPARED`가 나오면 `authenticated`가 `false`이므로 `--require-authenticated`를 주면 종료 코드 2입니다. `RECORDED_VERDICT_FAILED`와 `RECORDED_VERDICT_EMPTY`는 서명이 아니라 기록에 적힌 판정을 말하므로 `authenticated`를 바꾸지 않습니다. 위 표에 없는 이름은 [결과 읽는 법](results.md#signature)에서 찾으세요.

**덧붙은 `@context`.** `@context`는 필드 이름이 무엇을 뜻하는지 정합니다. W3C 규칙은 서명한 목록 뒤에 다른 것이 붙어도 서명을 맞는 것으로 봅니다. 그래서 `signature`는 `verified`이지만, 덧붙은 부분은 서명한 사람의 말이 아니므로 파일 전체를 믿지 않습니다. 보낸 쪽에서 원래 파일을 다시 받으세요.

**폐지된 증명서.** 발행자는 이미 보낸 증명서를 `credentialStatus`에 적힌 목록에서 취소합니다. 이 도구는 인터넷에 연결하지 않으므로 원격 주소를 조회하지 않습니다. 대신 v0.20.0부터 로컬 파일로 전달한 [W3C Bitstring Status List v1.0](#status-list) 스냅샷을 `--status-list`로 오프라인 검증할 수 있습니다. 목록 파일 없이 직접 확인했다면 `--status-checked`를 붙이고, 그 사실은 `notices`의 `CREDENTIAL_STATUS_STATED_BY_CALLER`로 남습니다(`--status-list`와 `--status-checked`는 함께 쓸 수 없습니다).

<a id="status-list"></a>
### 오프라인 폐기·정지 목록 (W3C Bitstring Status List v1.0)

`contracts createStatusList`로 [W3C Bitstring Status List v1.0](https://www.w3.org/TR/vc-bitstring-status-list/) 증명서를 만들고, `dte wrap`이나 `dte sd-sign`에 `--credential-status` JSON 파일을 넣어 발행합니다. 받는 쪽은 인터넷 없이 `--status-list`, `--status-list-key`(발행자 키와 다를 때), `--max-status-age-hours`(최대 허용 경과 시간)로 확인합니다.

```sh
node scripts/epcis.cjs contracts createStatusList --id https://example.org/status/rev-1 --issuer did:web:example.org --revoked 99 --valid-from 2026-12-26T00:00:00Z --sign-key ../my-keys/signing-key.pem --verification-method did:web:example.org#key-1 > status-list.json
```

- **압축 해제 상한**: GZIP 해제 크기를 2 MiB로 제한해 압축 해제 폭탄을 차단합니다(`TooLarge`).
- **실패 닫힘 검증**: 비트가 1인 `revocation` 항목은 `CREDENTIAL_REVOKED`, `suspension` 항목은 `CREDENTIAL_SUSPENDED`, `--max-status-age-hours` 초과 스냅샷은 `STATUS_LIST_STALE`로 종료 코드 2를 반환합니다. 상태 목록의 발행자가 증명서 발행자와 다르면 `STATUS_LIST_ISSUER_DIFFERS` 경고와 함께 `authenticated: false`가 됩니다.
- **군집 익명성 진단(Temporal Herd Privacy)**: 기본 목록 크기는 W3C 권장 하한인 131,072비트이며, 더 작은 목록(`STATUS_LIST_SMALL_HERD`)이나 폐기 비트가 1건뿐인 단일 폐기(`STATUS_LIST_SINGLETON_HERD`)는 반복 관찰 시 익명성이 약화될 수 있음을 `notices`와 `statusCheck.results[].privacy`에 알립니다.
- **한계**: 호출자가 전달한 로컬 스냅샷 시점의 비트만 검사합니다. 그 이후 새로 발행된 폐기 목록은 자동으로 내려받지 않으므로 별도 경로로 최신 스냅샷을 갱신하고 `--max-status-age-hours`로 시효를 제한하세요.

증명서에 이 도구가 뜻을 살피지 않은 항목이 더 있으면 `notices`의 `FIELDS_NOT_EVALUATED`에 이름이 나옵니다. 예를 들어 `termsOfUse`나 발행자가 직접 만든 `revoked`입니다. 이 알림은 `authenticated`를 바꾸지 않으니 내용을 직접 읽으세요.

`verifyReceipt`의 `valid`는 비교한 것 가운데 어긋난 것이 없다는 뜻입니다. **문서가 검사에 합격했다는 뜻이 아닙니다.** 합격 여부는 `verdict.valid`에 있습니다. **`--file`도 없고 확인한 서명도 없으면, 누군가 고치고 해시를 다시 계산한 기록도 `valid: true`입니다.** 그때는 `RECEIPT_NOT_CONFIRMED`가 나옵니다. 원본이나 공개키를 주면 사라집니다.

`judgmentStaleness`는 `--file`로 원본을 주면 판정에 적힌 기준, 시작 로트, 한도로 다시 계산해 비교합니다. 값이 다르면 `status`가 `differs`이고 `differences`에 다른 항목이 나옵니다. `checks.contents`가 `match`일 때만 숫자까지 확인한 것입니다. 원본이 없거나 달라져서 계산하지 못했으면 `why`에 까닭이 나옵니다. 판정할 때 일부러 뺀 식별자가 있으면 `JUDGMENT_LEFT_THINGS_OUT`으로, 정한 깊이에서 멈췄고 그 뒤로 이어지는 물건이 있으면 `JUDGMENT_DEPTH_LIMITED`로 알립니다. 둘 다 `notices`에 있습니다. `PROFILE_NAME_TAKEN`이 나오면 프로파일 이름만 보지 말고 `profile.decisions`를 읽으세요.

<a id="proves-not"></a>
### 서명이 증명하지 않는 것

- 기록된 이동이 실제로 일어났는지. 거짓 기록에도 서명할 수 있습니다.
- 그 키가 정말 그 회사 것인지. 이 도구는 DID 문서를 인터넷에서 찾지 않습니다.
- 증명서가 그 뒤에 폐지되지 않았는지. 폐지 목록 주소가 있으면 알려 주기만 합니다.
- 적힌 시각에 서명했는지, 규정에서 말하는 전자서명에 해당하는지, GS1 표준에 맞는지.

<a id="log"></a>
## 4. 투명성 로그

파일을 차례로 쌓아 두면 나중에 하나를 바꾸거나 빼거나 끼워 넣었을 때 드러나는 목록입니다. 목록 전체를 대표하는 값(`rootHash`)이 하나 나옵니다. IETF의 SCITT에서 쓰는 머클 트리 방식을 로컬 파일로 만들었고, 외부 서비스에 등록하지 않습니다.

```sh
node scripts/epcis.cjs contracts transparencyLog --file receipt-signed.json --file judgment-signed.json --sign-key ../my-keys/signing-key.pem --verification-method did:web:example.org#key-1 > log-1.json
node scripts/epcis.cjs contracts transparencyLog --existing-log log-1.json --file dte.json --sign-key ../my-keys/signing-key.pem --verification-method did:web:example.org#key-1 > log-2.json
node scripts/epcis.cjs contracts transparencyReceipt --log log-2.json --index 2 > inclusion.json
node scripts/epcis.cjs contracts transparencyConsistency --log log-2.json --old-size 2 > consistency.json
node scripts/epcis.cjs contracts verifyTransparency --entry dte.json --receipt inclusion.json --verify-key ../my-keys/signing-key.pub.pem
```

| 줄 | 하는 일 |
|---|---|
| 1 | 파일 두 개로 로그를 시작합니다. |
| 2 | 기존 로그에 하나를 더해 새 파일로 저장합니다. 옛 파일은 그대로 둡니다. |
| 3 | 번호가 2인 항목(0부터 세므로 세 번째)이 로그에 들어 있다는 증명을 만듭니다. |
| 4 | 항목이 2개였을 때의 로그가 지금 로그의 앞부분 그대로라는 증명을 만듭니다. |
| 5 | 받은 쪽이 파일과 증명, 여러분의 공개키로 확인합니다. |

**더하기 전에 옛 로그를 먼저 확인합니다.** 로그의 항목이 옆에 적힌 해시나 서명된 머리(`signedTreeHead`)와 맞지 않으면 `transparencyLog`, `transparencyReceipt`, `transparencyConsistency`는 아무것도 만들지 않고 종료 코드 2로 끝납니다. `transparencyLog`에 `--sign-key`를 주면 옛 머리의 서명까지 확인합니다.

| 상황 | 결과 |
|---|---|
| 항목을 고치거나 빼고 해시는 그대로 둔 로그 | `LOG_MISMATCH`, 종료 코드 2. 맞지 않는 자리는 `path`에 나옵니다. |
| 항목이나 로그에 이 도구가 쓰지 않는 필드가 있음 | `LOG_MISMATCH`, 종료 코드 2. 어느 해시에도 들어가지 않는 말이므로 새 로그로 옮기지 않습니다. |
| 항목을 고치거나 빼고 해시까지 다시 계산한 로그 | `TREE_HEAD_MISMATCH`, 종료 코드 2 |
| 다른 키로 서명한 머리 | `INVALID_TREE_HEAD_SIGNATURE`, 종료 코드 2. 키를 새로 만들었다면 `--verify-key`로 옛 공개키를 줍니다. |
| 서명한 적이 없는 로그에 처음 서명 | `EXISTING_LOG_NOT_SIGNED`, 종료 코드 0, 검토 필요. 새 서명은 이미 들어 있던 항목까지 보증합니다. |

로그는 넣은 파일을 통째로 담습니다. **로그 하나는 64 MiB까지입니다.** 넘게 되면 로그를 만들지 않고 `TooLarge`, 종료 코드 1로 끝납니다. 그때는 지금 로그를 그대로 보관하고, 다음 파일부터 `--existing-log` 없이 새 로그를 시작하세요. 옛 로그의 `rootHash`와 항목 수도 적어 두세요.

세 가지는 이 도구가 알 수 없습니다.

- **예전에 진짜로 서명한 로그를 다시 꺼내 온 경우.** 그때는 맞는 로그였으므로 서명도 맞습니다. 마지막 `rootHash`와 항목 수를 로그와 다른 곳에 적어 두고 비교하세요.
- **증명을 만드는 두 명령에서 머리의 서명이 여러분 것인지.** 이 명령들은 키를 받지 않고 항목과 머리가 맞는지만 봅니다. 서명은 `verifyTransparency --verify-key`로 확인합니다.
- **로그에 넣은 파일이 옳은지.** `verifyTransparency`의 `signature`, `validity`, `authenticated`는 로그의 머리에 관한 값입니다(`signatureOf: "tree-head"`). 항목에 따로 서명이나 유효 기간이 있으면 `ENTRY_NOT_CHECKED`가 확인할 명령을 알려 줍니다.

옛 로그가 이어졌는지 확인할 때는 전에 따로 적어 둔 `rootHash`를 씁니다. 증명 파일 안의 값을 다시 옮겨 적으면 아무것도 확인하지 못합니다.

```text
node scripts/epcis.cjs contracts verifyTransparency --consistency consistency.json --old-size 2 --old-root <전에 적어 둔 값> --new-size 3 --new-root <지금 받은 값>
```

**대표값을 어디서 얻었는지가 중요합니다.** 로그를 만든 사람은 다른 내용으로 로그를 통째로 새로 만들 수 있습니다. 그래서 결과는 둘을 나눠 보여 줍니다. `inclusion`은 계산이 맞는지, `trusted`는 대표값 자체를 믿을 근거가 있는지입니다. 근거는 여러분이 준 공개키로 확인한 서명, 또는 따로 받아 둔 값입니다. 둘 다 없으면 `valid: false`, `UNANCHORED_ROOT`, 종료 코드 3입니다.

```text
node scripts/epcis.cjs contracts verifyTransparency --entry dte.json --receipt inclusion.json --root <따로 받아 둔 rootHash> --tree-size 3
```

거래처와 `rootHash`를 정해진 날마다 주고받아 두면 한쪽이 몰래 로그를 바꿀 수 없습니다. 항목마다 적힌 `recordedAt`은 v0.15.0에서 만든 로그부터 대표값에 들어가므로 나중에 고치면 드러납니다. v0.14.x 로그의 `recordedAt`은 보호되지 않습니다. 어느 쪽이든 로그를 만든 사람이 적은 시각입니다. 서명 없이 `--root`만으로 확인하면 `RECORDED_TIME_RESTS_ON_ROOT`가 함께 나옵니다. 그 로그를 이 도구가 만들었는지 대표값만으로는 알 수 없기 때문입니다.

### 다중 목격자 공동서명과 분기(split-view) 탐지

v0.20.0부터 독립 목격자(witness)가 [C2SP `tlog-checkpoint`](https://c2sp.org/tlog-checkpoint) 형식의 체크포인트에 Ed25519 공동서명을 붙이고(`contracts witnessCheckpoint`), 검증자는 운영자 키나 `--root`와 독립적으로 목격자 쿼럼(`--checkpoint`, `--witness-key`, `--quorum`)을 신뢰 앵커(`anchors: ["witness-quorum"]`)로 검증할 수 있습니다.

```sh
node -e "const c=require('node:crypto'),f=require('node:fs'),d='../my-keys/',k=c.generateKeyPairSync('ed25519');f.writeFileSync(d+'witness-key.pem',k.privateKey.export({type:'pkcs8',format:'pem'}),{flag:'wx',mode:0o600});f.writeFileSync(d+'witness-key.pub.pem',k.publicKey.export({type:'spki',format:'pem'}),{flag:'wx'})"
node scripts/epcis.cjs contracts witnessCheckpoint --log log-2.json --origin example.org/epcis-log --witness-key ../my-keys/witness-key.pem --verification-method did:web:witness.example.org#key-1 > checkpoint.json
node scripts/epcis.cjs contracts verifyTransparency --entry dte.json --receipt inclusion.json --checkpoint checkpoint.json --witness-key ../my-keys/witness-key.pub.pem --quorum 1
```

- **운영자 자가 서명 제외**: 로그 운영자의 키로 직접 붙인 목격자 서명은 `WITNESS_EQUALS_OPERATOR`로 경고하고 독립 쿼럼 수에서 제외합니다.
- **분기(split-view) 및 롤백 탐지**: `witnessCheckpoint --previous-checkpoint`에 이전 체크포인트와 `--consistency` 증명을 주면 `treeSize` 역행이나 불일치 시 서명을 거부합니다. `verifyTransparency --compare-checkpoint`(크기가 다르면 `--compare-consistency` 포함)는 같은 `origin`에서 서로 다른 `rootHash`를 보인 분기를 `SPLIT_VIEW_EQUIVOCATION`(종료 코드 2)으로 탐지합니다.
- **중계 로그 출처 표시**: 다른 저장소 기록을 중계해 담을 때는 `transparencyLog --relayed-from <원본>`을 지정합니다. 결과에 `relayedFrom`과 `RELAYED_ORIGIN_UNPROVEN` 알림이 남아 `recordedAt`이 원본 최초 수집 시각이 아님을 명시합니다.

<a id="mask"></a>
## 5. 식별자를 가려서 넘기기

`dte mask`는 로트, 일련번호, 장소, 거래 번호, 확장 필드처럼 회사 정보가 될 수 있는 값을 해시로 바꾸거나 지웁니다. 사건 종류, 표준 업무 단계와 상태, 시각, 수량과 단위는 남습니다. 센서값은 온도나 무게처럼 표준 목록에 있는 측정 종류일 때만 남습니다. 직접 정한 측정 종류의 값과 단위, 위치를 알려 줄 수 있는 값은 지웁니다. 위도·경도·고도, `x`·`y`·`z`나 방위각처럼 축(`component`)을 적은 길이와 각도, 축을 적은 단위 없는 수(`Dimensionless`, `Count`), 어느 축인지 적지 않은 각도(`Angle`)입니다. 가속도, 속력, 자기장처럼 위치가 아닌 측정값은 축이 있어도 남습니다. 결과의 `masking`에 남긴 것, 바꾼 것, 지운 것의 경로와 건수가 나옵니다. **시각과 수량도 회사 정보라면 이 기능만으로는 부족합니다.**

일련번호는 규칙이 뻔해서 그냥 해시하면 번호를 하나씩 넣어 보는 방법으로 알아낼 수 있습니다. 그래서 비밀값을 섞습니다.

```sh
node scripts/epcis.cjs dte secret --out ../my-keys/mask-secret.txt
node scripts/epcis.cjs dte mask --file kits/full/examples/epcis/r7.json --secret-file ../my-keys/mask-secret.txt > masked.json
node scripts/epcis.cjs dte prove --masked masked.json --original kits/full/examples/epcis/r7.json --secret-file ../my-keys/mask-secret.txt
```

| 가진 것 | 할 수 있는 일 | 할 수 없는 일 |
|---|---|---|
| 가린 파일만 | 사건의 순서, 종류, 시각, 수량을 봅니다. 같은 물건이 여러 사건에 나오는 것은 압니다. | 어느 로트인지 알아내거나 짐작한 번호가 맞는지 시험하기 |
| 가린 파일과 비밀값 | 자기가 아는 번호가 들어 있는지 `dte prove`로 확인합니다. | 모르는 번호를 되돌려 읽기. 다만 짐작한 번호는 하나씩 시험할 수 있습니다. |

- `dte prove`의 `matches`는 두 곳에 다 있는 식별자이고 `unmatched`는 가린 파일에 없는 식별자입니다. `linked: true`는 하나라도 맞았다는 뜻입니다. `--uri`로 번호를 줄 때는 원본에 적힌 글자 그대로 주세요. 원본에 `ext:unit1`로 적힌 번호를 전체 주소로 주면 `unmatched`로 나옵니다. 물건이나 사건이 맞았는지는 `goodsOrEventMatched`에 있습니다. 장소와, 로트도 일련번호도 없는 품목 번호(GTIN)는 물건으로 치지 않습니다. 다른 납품에도 똑같이 나오기 때문입니다. `--original`로 준 문서와 장소, 거래처, 주문 번호, 품목 번호 따위만 같으면 `NO_GOODS_OR_EVENT_MATCHED`로 알립니다. 종료 코드는 0입니다.
- 비밀값은 개인키처럼 보관합니다. 잃어버리면 가린 파일을 확인할 수 없으므로 원본을 새 비밀값으로 다시 가려야 합니다.
- 비밀값을 받은 사람은 가린 번호를 시험할 수 있으므로 **거래처마다 다른 비밀값**을 만드세요. 같은 비밀값으로 가린 파일끼리는 같은 물건을 서로 이어 볼 수 있습니다.
- 당사자를 해시 대신 공개해도 되는 식별자로 바꾸려면 `--party-map 내-대응표.json`을 줍니다. `{"<장소나 회사 주소>": "did:web:example.com"}` 형식입니다.

`--allow-guessable`을 주면 비밀값 없이 옛 방식으로 가립니다. 짐작으로 알아낼 수 있다는 경고가 결과에 남습니다. `cbv validate --receipt --mask`와 `contracts validationReceipt --mask`, `contracts judgmentProfile --profile strict`에도 같은 규칙이 적용됩니다.

### 가린 검증 기록을 거래처에 보내기

`contracts validationReceipt --mask`의 출력은 검사 보고서와 그 안의 `receipt`로 되어 있습니다. 서명은 `receipt`만 보호합니다. **거래처에는 `receipt` 부분만 보내세요.** 거래처는 비밀값 없이 그 파일을 확인하고 종료 코드 0을 받습니다.

```sh
node scripts/epcis.cjs contracts validationReceipt --file kits/full/examples/epcis/r7.json --mask --secret-file ../my-keys/mask-secret.txt --sign-key ../my-keys/signing-key.pem --verification-method did:web:example.org#key-1 > receipt-masked.json
node -e "const f=require('node:fs'),t=new TextDecoder().decode(f.readFileSync('receipt-masked.json'));f.writeFileSync('receipt-only.json',JSON.stringify(JSON.parse(t).receipt))"
node scripts/epcis.cjs contracts verifyReceipt --receipt receipt-only.json --verify-key ../my-keys/signing-key.pub.pem --key-owner did:web:example.org --require-authenticated
```

| 확인하는 사람 | 파일 | 결과 |
|---|---|---|
| 비밀값이 있는 사람 | 출력 전체 | 보고서까지 비교합니다. 알림이 없고 종료 코드 0입니다. |
| 비밀값이 없는 거래처 | `receipt`만 | 알림이 없고 종료 코드 0입니다. 건수와 규칙 코드는 `receipt.verdict`에서 읽습니다. |
| 비밀값이 없는 거래처 | 출력 전체 | 프로파일, 건수, 규칙 코드만 비교합니다. 다르면 종료 코드 2입니다. 같아도 `findings`의 위치와 설명은 비교할 수 없으므로 `REPORT_NOT_COMPARED`가 나오고 `authenticated`는 `false`입니다. |

쓰는 표준과 구현 근거는 [참고문헌](references.md#evidence-v0140)에 있습니다.

<a id="sd-jwt"></a>
## 6. 서명을 유지한 채 일부만 보여 주기 (SD-JWT)

`dte mask`로 필드를 가리면 원래 서명이 깨집니다. 아래 세 명령은 처음 서명한 회사의 서명을 그대로 둔 채 일부 필드를 빼고 넘기게 합니다. 서명할 때 필드마다 값 대신 해시를 넣고 값은 따로 붙여 두므로, 넘기는 쪽은 보여 주기 싫은 값만 떼어 내면 됩니다. 받는 쪽은 인터넷 없이 서명과 값을 확인합니다. 형식은 [RFC 9901](https://www.rfc-editor.org/rfc/rfc9901)입니다.

```sh
node scripts/epcis.cjs dte sd-sign --file kits/full/examples/epcis/r7.json --id https://example.org/credentials/sd-r7 --issuer did:web:example.org --issuer-name "Example Org" --valid-from 2026-12-26T00:00:00Z --valid-until 2036-12-26T00:00:00Z --sign-key ../my-keys/signing-key.pem --verification-method did:web:example.org#key-1 --decoys 2 > sd-issued.json
node scripts/epcis.cjs dte sd-disclose --file sd-issued.json --hide bizTransactionList > sd-redacted.json
node scripts/epcis.cjs dte sd-verify --file sd-redacted.json --source kits/full/examples/epcis/r7.json --verify-key ../my-keys/signing-key.pub.pem --key-owner did:web:example.org --require-authenticated
```

| 명령 | 누가 쓰나 | 하는 일 |
|---|---|---|
| `dte sd-sign` | 서명하는 회사 | 개인키로 서명합니다. **결과에는 모든 값이 들어 있습니다.** 다 보여 줘도 되는 상대에게만 보내세요. |
| `dte sd-disclose` | 넘기는 회사 | 개인키 없이 값을 떼어 냅니다. `--hide <필드>`로 가릴 것을, 또는 `--reveal <필드>`로 남길 것을 고릅니다. 위 예는 주문 번호를 가립니다. **거래처에는 이 결과를 보냅니다.** |
| `dte sd-verify` | 받는 회사 | 서명, 유효 기간, 서명한 쪽, 보이는 사건의 규칙을 확인합니다. `--source`를 주면 원본 문서와도 비교합니다. |

### 가릴 수 있는 필드

| 필드 | 가릴 수 있나 |
|---|---|
| `type`, `eventID`, `eventTime`, `eventTimeZoneOffset`, `action`, `errorDeclaration` | 언제나 보입니다. 가리려고 하면 거절합니다. |
| `readPoint`, `bizLocation`, `sourceList`, `destinationList`, `bizTransactionList`, `ilmd`, `sensorElementList`, `certificationInfo`, 접두사가 있는 확장 필드 | 따로 정하지 않아도 가릴 수 있습니다. |
| 제품·상자 번호(`epcList`, `childEPCs` 등), 수량, `bizStep`, `disposition`, 그 밖의 필드 | `sd-sign` 때 `--disclose-field epcList`처럼 적어야 가릴 수 있습니다. |

`--disclose-field`를 하나라도 적으면 **적은 필드만** 가릴 수 있습니다. 둘째 줄의 필드도 함께 가리려면 모두 적으세요. `--disclose-all`은 언제나 보이는 것을 뺀 모든 필드를 가릴 수 있게 합니다. 사건의 수, `eventID`, 확장 필드에 쓴 접두사와 그 주소는 가릴 수 없습니다. `@context`에 `ext:recipe`처럼 이름째로 정의한 필드는 값을 가려도 이름이 남습니다. `--decoys 2`는 사건마다 뜻 없는 해시를 둘씩 더 넣어, 받는 쪽이 해시 개수로 가린 필드 수를 짐작하기 어렵게 합니다.

### 넘기는 쪽이 볼 것

`sd-disclose`는 무엇을 가렸고 받는 쪽이 어떤 필드를 읽을 수 있는지 화면(표준 오류 출력)에만 적습니다. 거래처로 가는 파일에는 가린 필드의 이름과 개수가 들어가지 않습니다.

| 상황 | 결과 |
|---|---|
| `--hide`가 아무것도 가리지 못함(오타, 대소문자, 없는 사건 번호) | 파일을 만들지 않고 종료 코드 1 |
| `--hide`로 적은 필드가 가릴 수 없게 서명되어 있음 | 파일을 만들지 않고 종료 코드 1. 가리려면 `--disclose-field`를 넣어 다시 서명해야 합니다. `--hide "*"`만 가릴 수 있는 것을 가리고 나머지를 화면에 적습니다. |
| 가린 번호를 다른 필드에서 읽을 수 있음 | `HIDDEN_VALUE_STILL_SHOWN`, 종료 코드 0. `bizLocation`을 가려도 `readPoint`에 같은 장소가 있으면 읽힙니다. 그 필드도 가리세요. URN과 웹 주소처럼 표기가 다르거나, 그 장소의 문 번호만 보여도 알립니다. **번호만 비교하므로** `ilmd`에 글로 적은 로트가 제품 번호 안에도 있는 것은 알리지 못합니다. |
| `eventID`가 사건 내용의 해시(`ni:///sha-256;…`)임 | `HIDDEN_VALUE_GUESSABLE`, 종료 코드 0. 장소나 짧은 번호는 하나씩 넣어 보는 방법으로 알아낼 수 있습니다. 그러면 곤란한 사건에는 `eventID`로 UUID를 적어 서명하세요. |
| `--reveal`로 적은 필드가 어느 사건에도 없음 | `NOTHING_TO_REVEAL`, 종료 코드 0 |

사건 하나만 고르려면 `--hide "event[0].readPoint"`처럼 0부터 세는 번호를 붙입니다. `*`는 가릴 수 있는 모든 필드, `*ext`는 접두사가 있는 모든 필드입니다.

### 받는 쪽이 볼 것

`valid`, `signature`, `validity`, `signer`, `authenticated`의 뜻은 [`dte verify`](#verify)와 같습니다. 가린 필드가 있으므로 다음이 더 나옵니다.

| 나오는 것 | 뜻 |
|---|---|
| `FIELDS_REDACTED` | 해시만 오고 값은 오지 않은 필드의 수입니다. 서명한 쪽이 더 넣은 뜻 없는 해시도 함께 셉니다. |
| `RULES_NOT_CHECKED` | 가렸을 수 있는 필드가 있어야 판단할 수 있는 규칙과 그 사건입니다. 보이는 부분은 그대로 검사합니다. |
| `content: partial`과 `SELECTIVE_SUBSET` | `--source`로 준 원본의 필드 일부가 가려졌습니다. 어느 사건의 어느 필드인지는 `sourceComparison.redactedByEvent`에 있습니다. |
| `DIGESTS_BEYOND_SOURCE` | 원본의 필드로 설명되지 않는 해시의 수입니다. `--decoys`로 넣은 것이거나, 원본에 없는 필드를 서명하고 가린 것입니다. |
| `SOURCE_SUBSET` | 원본의 사건 일부가 통째로 빠졌습니다. 검토 필요로 알립니다. |
| `EVENT_MODIFIED`, `EVENT_EXTRA`, `SOURCE_MISMATCH` | 보이는 필드가 원본과 다름, 원본에 없는 사건, 접두사가 가리키는 주소가 다름. 종료 코드 2입니다. |
| `HIDDEN_OUTSIDE_EVENTS` | 사건 밖의 값이 가려져 있습니다. 유효 기간의 끝이나 폐지 목록 주소일 수 있으므로 `authenticated`는 `false`입니다. 보낸 쪽에 그 값을 달라고 하세요. 이 도구의 `sd-sign`은 그런 파일을 만들지 않습니다. |

### 알아 둘 것

- 한 번 서명한 파일에서 만든 두 결과는 서명이 같습니다. 두 거래처가 서로 견주면 같은 원본에서 나온 것을 알 수 있습니다.
- **배열 원소 선택 공개 (v0.20.0)**: `dte sd-sign --disclose-array-field epcList`로 목록(`epcList`, `childEPCs` 등)의 개별 원소를 `{"...": "<digest>"}` 자리표시자로 서명하고, `dte sd-disclose --hide "event[0].epcList[1]"`처럼 일부 원소만 가릴 수 있습니다. `--source` 대조는 공개된 원소가 원본 배열의 순서 보존 부분열인지 검증합니다.
- **보유자 키 바인딩 `kb+jwt` (v0.20.0)**: `dte sd-sign --holder-key <보유자 공개키>`로 `cnf.jwk`를 서명하고, 넘기는 쪽이 `dte sd-disclose --kb-sign-key <보유자 개인키> --nonce <도전값> --audience <검증자 URI>`로 `kb+jwt`(`sd_hash` 결합)를 붙입니다. 받는 쪽은 `dte sd-verify --expected-nonce --expected-audience --require-key-binding`으로 보유자 서명과 `sd_hash`를 검증합니다.
- **폐기 목록**: 발행자의 DID 문서와 원격 폐기 목록은 인터넷에서 찾지 않습니다. 로컬 목록 파일은 `--status-list`로, 직접 확인한 경우에만 `--status-checked`로 검증합니다.
- 증명서 하나에 사건은 1,000개, 가릴 수 있는 필드는 100,000개, 파일은 64 MiB까지입니다.
- v0.17.0에서 `sd-disclose`로 만든 파일을 이미 보냈다면 [v0.18.0 안내](releases/v0.18.0.md#v0170-options)를 읽으세요. 가린 필드의 이름과 개수가 파일에 적혀 있었습니다.

쓰는 표준과 구현 근거는 [참고문헌](references.md#evidence-v0200)에 있습니다.

<a id="untp-dpp-dcc"></a>
## 오프라인 UNTP DPP/DCC 및 RFC 9264 Linkset 점검 (v0.21.0)

DTE뿐 아니라 UNTP `DigitalProductPassport`(DPP), `DigitalConformityCredential`(DCC), 그리고 UNTP Identity Resolver / GS1 Digital Link용 RFC 9264 `application/linkset+json` 문서도 네트워크 호출 없이 오프라인에서 구조·서명·교차 연결을 검증할 수 있습니다.

<!-- verify-docs: skip needs your own DPP, DCC or linkset JSON files -->
```sh
node scripts/epcis.cjs contracts verifyUntp --file dpp.json --dte credential.json --verify-key ../my-keys/signing-key.pub.pem --key-owner did:web:example.org --require-authenticated
node scripts/epcis.cjs contracts verifyUntp --file dcc.json --dpp dpp.json --status-list status-list.json --verify-key ../my-keys/signing-key.pub.pem --key-owner did:web:example.org
node scripts/epcis.cjs contracts auditLinkset --file linkset.json --credential dpp.json --fail-on-review
```

- **`contracts verifyUntp`**: W3C VC v2·UNTP 컨텍스트, `issuer` DID, 유효 기간, `eddsa-jcs-2022` 서명 및 오프라인 `--status-list`를 검사합니다. DPP에서는 `product.id`(GS1 Digital Link 검사숫자 포함), `granularityLevel`(`item|batch|model`), `materialsProvenance[].massFraction` 합계(1.0 초과 거부), `conformityClaim`, 그리고 `--dte`로 넘긴 오프라인 DTE/EPCIS 사건과의 제품·추적 링크 일치를 확인합니다. DCC에서는 `assessment[]` 구조와 `--dpp` 제품 일치를 점검합니다.
- **`contracts auditLinkset`**: RFC 9264 `{ linkset: [...] }` 구조, 앵커 URI 프래그먼트 금지, GS1 Digital Link 앵커 검증, 비암호화 `http://` 경고(`--allow-http`로 완화 가능), 중복 `href` 및 `--credential` 교차 일치를 오프라인 감사합니다.
- **한계**: 원격 DID 문서, 외부 리졸버 엔드포인트, 공인 적합성 인증기관(CAB) 조회를 수행하지 않으며, 법적 제품 적합성 인증이 아닙니다. 근거 문헌은 [참고문헌](references.md#evidence-v0210)에 있습니다.
