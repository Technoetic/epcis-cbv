# 센서 시계열 회귀 벤치마크

`npm run benchmark:sensor`는 PostgreSQL, 외부 API, npm 의존성 없이 동작합니다.
검증용 합성 EPCIS 출하 6건에서 임계값을 선택하고, 겹치지 않는 별도 12건에서 비교합니다.
출하에는 순간 급등, 지속 이탈, 정상 변동, 정상 제상, 관측 누락 및 불규칙 표본이 포함됩니다.
이 데이터는 실제 제품 허용 온도나 기준을 나타내지 않습니다.

- **현행 기본 및 보정 k-NN:** 기존 `sensorTraceAnomaly`를 그대로 호출합니다. 기본 임계값 2.5 외에 검증용 임계값을 보정한 대조군을 둡니다.
- **비겹침 k-NN:** 같은 측정점이 들어 있는 창은 이웃 후보에서 제외합니다. 유효한 이웃이 `k`개 미만인 창은 채점하지 않습니다. 이 옵션은 벤치마크에서 명시적으로 설정하며 기존 기본값을 바꾸지 않습니다.
- **이동 중앙값/MAD:** 바로 앞의 8개 관측만 참조하고, 센서 단위의 고정 분산 하한을 둡니다. 잇따른 경보점은 한 구간으로 묶습니다.

회고 모드에서 예측과 정답이 시간상 겹치면 탐지로 셉니다. 어떤 정답과도 겹치지 않는 경보를 오경보로 세고, 전체 출하 건수로 나눕니다. 구간이 길어지는 불이익을 직접 반영하지 않는 기본 지표이므로, 규격 시험이나 [Tatbul 외 구간 평가지표](https://papers.neurips.cc/paper_files/paper/2018/hash/8f468c873a32bb0619eaeb2050ba45d1-Abstract.html) 구현과 동일하지 않습니다. TIME_GAP은 별도로 기록하며 온도 이상 탐지 점수에 합치지 않습니다. 보정에는 구간 재현율과 경보 중첩 정밀도의 조화평균을 쓰며 동률이면 오경보가 적은 후보, 그다음 낮은 임계값을 고릅니다.

재생 모드는 매 관측 시각까지 도착한 표본만 다시 계산합니다. 처음 겹치는 경보가 나타난 시각에서 정답 시작 시각을 빼서 지연을 구합니다. 지연 중앙값은 탐지 건만 대상으로 하므로 미탐과 이탈 종료 전 탐지 건수를 함께 보세요. 관측 시각과 수신 시각이 같다고 가정하는 오프라인 재생이며 운영 실시간 감시 기능은 아닙니다.

## 외부 라벨 데이터 검증

[TSB-UAD 논문](https://www.vldb.org/pvldb/vol15/p1697-paparrizos.pdf)과 [공개 벤치마크](https://github.com/TheDatumOrg/TSB-UAD)를 참고했습니다. 외부 데이터는 포함하거나 자동 다운로드하지 않습니다. 사용권을 확인한 온도 시계열을 아래 형식으로 변환해 비교할 수 있습니다. 온도 값은 섭씨, `t`와 라벨 경계는 같은 기준점에서 센 정수 분입니다. 입력은 최대 12건, 건당 96점이며 양 끝이 포함된 라벨은 정렬돼 있고 서로 겹치지 않아야 합니다. 외부 데이터로 임계값을 다시 고르지 않습니다.

```json
[
  {
    "id": "example",
    "points": [{"t": 0, "value": 4.1}, {"t": 10, "value": 8.7}],
    "labels": [{"start": 10, "end": 10}]
  }
]
```

```text
npm run --silent benchmark:sensor -- --input 내-라벨-자료.json > sensor-benchmark.json
```

`내-라벨-자료.json`은 위 형식으로 만든 여러분의 파일입니다. Windows PowerShell 5.1에서는 `>` 대신 [Out-File로 저장](results.md#save)하세요.

**합성 비교 결과:** 임계값을 보정한 현행 방식과 비겹침 방식 모두 이탈 4건을 탐지했고, 각각 출하당 오경보 0.33건이었습니다. 이동 중앙값/MAD는 이탈 4건과 출하당 오경보 0.67건이었습니다. 이 작은 표본에서 비겹침 방식의 개선은 확인되지 않아, 현행 기본값을 유지합니다. 이 수치를 현장 성능이나 적합성 판정으로 사용하지 않습니다.

## v0.8.0에서 보고서에 더한 항목

기존 4개 메서드의 임계값 선택과 수치(`knn-current-default` 임계 2.5·이탈 4/4·경보 10·정밀도 0.6·오경보 0.3333, `knn-no-overlap` 경보 8·정밀도 0.5, `rolling-median-mad` 정밀도 0.3333)는 v0.7.0과 같고, 아래 키가 추가로 붙습니다. 기본 탐지값이나 경보 집합은 바꾸지 않습니다.

- **`hygiene`·`errorAsZero`·`scoreable`** (`evaluate()`): `hygiene.missingData`(TIME_GAP 경고 수·미채점 출하 수·`insufficient` 수), `hygiene.deviation`(이탈 라벨·탐지·미탐), `hygiene.nonTarget`(라벨 없는 출하와 그 오경보). 기존 `intervalRecall`·`falseAlertsPerShipment`은 누락·미채점 출하를 0점으로 포함한 `errorAsZero` 분모임을 명시하고, 미채점 출하를 분모에서 제외한 `scoreable`을 나란히 보고합니다. `byShipment[]`에는 `unscoredReason`과 `class`(`data_gap` | `deviation` | `none`)가 붙습니다. 합성 holdout 12건은 모두 채점되므로 두 값이 같고, `TIME_GAP` 경고는 2건(`missing-35`, `missing-65`)입니다.
- **`leakageAudit`** (외부 `--input`이 있을 때만): 외부 시계열을 합성 보정 6건·holdout 12건 및 외부 입력끼리 내용 지문(`seriesDigest`, `labelDigest`, 연속 8점 창 지문)으로 대조합니다. 플래그 어휘는 `EXACT_DUPLICATE_SYNTHETIC`, `PREFIX_OVERLAP_SYNTHETIC`, `DUPLICATE_EXTERNAL`, `SHARED_WINDOW_BETWEEN_FIXTURES`입니다. 플래그가 붙은 픽스처는 분모에서 지우지 않고 0점 처리하며(정답 인정 안 함, 경보 무시) `clean`/`cleanByMethod`와 `flaggedRate`를 함께 냅니다. 값 하나만 고쳐도 피할 수 있으므로 실수로 섞인 자료를 찾는 기본 점검이지 보안 장치가 아닙니다. 어떤 무편향 추정치도 제공하지 않습니다.
- **`scoreAxes`·`knn-score-z`**: `knn-score-z`는 `knn-current-default`와 같은 임계·경보에 `scoreAxes:true`만 더한 리포트 전용 비교 메서드입니다. `z=(S−m(L))/(0.5·m(L))`의 `m(L)`은 같은 호출 안의 채점 창 또는 `calibration` 입력에서 `(L, kthDistance)` 표본이 20건 이상이고 **길이 구간이 2개 이상**일 때만 구간별 중앙값 선형 보간으로 만듭니다. v0.9.0의 합성 보정 6건을 합산하면 공백을 넘는 창 3개를 제외해 표본은 195개, 구간 길이는 두 종류입니다. 각 출하 건을 독립적으로 평가하므로 서로 다른 출하의 표본은 보정에 공유하지 않습니다. 기본 합성 평가에서는 `calibrated:false`, `uncalibrated:true`, `disagreementCases:0`, `compared:0`입니다. `scoreBands {high, medium}`를 명시하고 보정된 경우에만 `high`/`medium`/`low`(경계값 포함)를 매기며 미설정 시 `uncalibrated`, 보정 전에는 `unknown`입니다.
- **`truncationMonotonicity`** (관찰값, 게이트 아님): 합성 holdout(+외부) 각 출하에 대해 `k∈{1,2,3}`, `windowSize∈{2,3,4}`, `step∈{1,2}`, 점 접두사 길이(전체·48·32·24·16), `excludeOverlappingNeighbors∈{false,true}`를 한 번에 하나씩 바꿔 경보 구간 집합을 비교합니다. 좁힌 설정이 넓은 설정에 없던 경보 구간을 새로 만들면 `nonMonotoneCases`에 기록합니다. 기본 합성 holdout에서 확인 수 108건 중 24건(prefixLength 6, k 2, windowSize 10, step 4, excludeOverlappingNeighbors 2)이 관찰됩니다.

**한계:** `sensorTraceAnomaly`의 점수는 현재 호출 범위(시간 창·뿌리·`k`·`step`)의 채점 창 중앙값으로 정규화하므로, 일부 창만 잘라 계산한 결과는 전체 창 결과의 접두사가 아닙니다. 위 스윕은 이 비단조성을 관찰값으로 남길 뿐 기본 탐지값을 바꾸지 않습니다. 합성 수치는 현장 성능·GS1 인증·제품 적합성 판정이 아닙니다.

<a id="time-gaps"></a>
## v0.9.0 공백 양쪽의 측정값 분리

같은 기기·측정 유형·성분·단위에서 양의 관측 간격 중앙값에 `timeGapFactor`(기본 3)를 곱한 값보다 **큰** 간격을 경계로 삼습니다. 간격이 같은 시각의 중복이나 단위 혼재는 기존 검토 절차를 따릅니다.

| 길이 4, 이웃 2, 이동 폭 1 | 후보 창 | 공백을 넘는 창 | 남은 창 | 실제 채점 |
|---|---:|---:|---:|---:|
| 1분 간격 8개, 중앙 간격만 3분 | 5 | 0 | 5 | 5 |
| 같은 값과 순서, 중앙 간격만 4분 또는 60분 | 5 | 3 | 2 | 0 |

공백이 있을 때 `gapAudit`의 `candidateWindows`, `excludedCrossGap`, `retainedWindows`, `scoredWindows`가 이 순서의 집계입니다. 이동 폭의 시작점은 원래 시계열에서 유지합니다. 창 하나가 여러 공백을 지나도 한 번만 제외합니다.

기본 점수는 구간 안에서만 정규화하고 유클리드 또는 DTW 거리를 계산합니다. 구간마다 `minPoints`와 이웃 수 조건을 적용하고 경보 병합도 구간 안에서 끝냅니다. `series[].segments`에 구간의 길이, 상태와 창 수가 남습니다. 일부 구간이 충분해도 다른 구간은 `insufficient`일 수 있습니다. 모든 구간의 표본이 부족하면 상위 `insufficient`도 참입니다.

선택 기능 `--score-axes`에서 분리된 시계열의 `axes.L`은 `null`입니다. 개별 구간과 이상 구간은 각 구간의 길이를 사용합니다. 보조 지표 `z`의 보정 분포에는 같은 호출의 여러 구간 또는 명시한 보정 표본이 들어갈 수 있습니다. 기본 점수와 경보에는 영향을 주지 않습니다. 이 합성 사례로 현장 오탐률을 추정할 수 없습니다.

<a id="v0140-focus"></a>
## v0.14.0 접두사 단조 FOCuS 온라인 탐지와 간격 가중 통계

기존 k-NN 및 이동 중앙값/MAD 메서드의 임계값과 수치는 그대로 유지하면서, 인과형 온라인 변화점 탐지기 **`focus-online`**(Dilillo 외 `arXiv:2312.08817` Poisson-FOCuS 및 Romano 외 `arXiv:2110.08205` / JMLR 2023 Gaussian-FOCuS 패턴)과 불규칙 표본용 **`--interval-weighted`** 통계(`arXiv:1304.6616`)를 옵트인으로 추가했습니다.

- **`focus-online`**: 처음 `warmup`(기본 6)개 표본의 중앙값을 정상 수준으로 고정하고(다른 기준을 주는 방법은 [아래](#sensor-reference)), 이후 매 시점마다 그때까지 도착한 표본만으로 2차 로그우도 상한 포락선(FOCuS)을 갱신하며 경보 후 즉시 재무장합니다. `benchmark-sensor.cjs`의 `focusPrefixMonotonicity` 블록은 holdout 12건의 모든 접두사 길이 `1..N-1`(총 420회)에서 소급 경보 생성·취소가 **0건**임을 검증합니다. **표본이 시간 순서로 도착할 때만** 맞는 성질입니다. 과거 시각의 표본이 늦게 들어오면 이전 경보가 바뀌거나 사라질 수 있습니다.
- **합성 holdout 12건 비교**: 재현율만으로는 방법을 고를 수 없으므로 정밀도를 나란히 적습니다.

  | 방법 | 임계값 | 이탈 탐지 | 경보 | 그중 오경보 | 정밀도 | 출하당 오경보 | 지연 중앙값 |
  |---|---:|---:|---:|---:|---:|---:|---:|
  | `knn` 기본값 | 2.5 | 4/4 | 10 | 4 | 0.6 | 0.33 | 0분 |
  | `focus-online` 기본값 | 10 | 4/4 | 10 | 6 | 0.4 | 0.5 | 0분 |
  | `focus-online` 보정값 | 100 | 4/4 | 4 | 0 | 1.0 | 0 | 0분 |

  `focus-online` 기본값의 오경보 6건은 모두 주기적인 제상 구간(`+2.3°C`)입니다. 임계값 100은 보정용 6건에서 고른 값으로, 이 합성 자료의 급등폭 `+4.2°C`와 제상폭 `+2.3°C` 사이를 가르는 값일 뿐입니다. 다른 자료의 권장값이 아닙니다. 이탈은 모두 16번째 표본 이후에 시작합니다. 이 수치는 현장 성능이나 제품 적합성 판정이 아닙니다.
- **`--interval-weighted`**: 사다리꼴 인접 시간 간격 가중치로 시간 가중 평균·표준편차·Kish 유효 표본 수(`effectiveSampleSize`)와 표본 불규칙도(`samplingIrregularity`)를 보고해 군집 표본 편향을 정량화합니다. 기본 k-NN 경보 집합에는 영향을 주지 않습니다.

<a id="sensor-reference"></a>
## v0.18.0 무엇을 정상으로 볼지 정하기

두 탐지법은 모두 **시계열을 자기 자신과 비교**합니다. 출하 처음부터 끝까지 온도가 높았다면 비교할 정상 구간이 없어 이상이 나오지 않습니다. 제품의 허용 범위를 알면 먼저 그 값을 주세요.

| 옵션 | 뜻 | 처음부터 높은 온도 |
|---|---|---|
| `--min 2 --max 8` | 제품의 허용 범위. 통계 없이 값을 하나하나 견줍니다. 기기 번호가 없는 값도 견줍니다. `knn`과 `focus-online` 모두에서 됩니다. 요약 보고의 `minValue`, `maxValue`, `meanValue`와 백분위 값 `percValue`도 봅니다. 최솟값만 있는 보고로는 `--max`를 확인할 수 없으므로 견주지 못한 보고로 셉니다. | 첫 표본부터 `LIMIT_EXCEEDED` |
| `--baseline-from 정상기록.json` | 정상으로 확인한 다른 출하의 기록(같은 측정·단위 12점 이상)을 기준으로 삼습니다. `--method focus-online`에서만 됩니다. | 첫 표본부터 경보 |
| `--target 4` | 정상 수준을 숫자로 줍니다. 처음 `warmup`개로 잡음 크기를 잰 뒤 함께 판정합니다. `--method focus-online`에서만 됩니다. | `warmup`번째 표본에서 경보하고 `changeStart`에 시작을 적음 |
| 없음 | 처음 `warmup`개를 정상으로 봅니다. | **보이지 않습니다.** `notices`에 `BASELINE_FROM_FIRST_SAMPLES`가 나옵니다. 뒤에 값이 내려가 경보가 나면 `alerts`에 `POSSIBLE_RECOVERY`도 나옵니다. 처음이 높았다가 정상으로 돌아온 것일 수 있다는 뜻입니다. |

측정이나 단위가 둘 이상이면 `--measurement Temperature --uom CEL`처럼 어느 것에 적용할지 적어야 합니다. 단위가 하나뿐이어도 온도의 한계와 `--target`에는 `--uom`을 적으세요. 적지 않으면 기록의 숫자와 그대로 견주므로, 화씨로 적힌 기록이 `--min 2 --max 8`을 통과할 수 있습니다. 이때 온도가 섭씨가 아니면 `LIMIT_UNIT_NOT_STATED`로 알립니다. 허용 범위는 그 측정의 모든 성분(`component`)에 적용하며, `--component x`로 하나만 고를 수 있습니다. 성분이 둘 이상인 측정에 `--target`을 쓰려면 `--component`도 적어야 합니다.

허용 범위를 준 실행은 종료 코드로 판정합니다.

| 종료 코드 | `limitCheck.verdict` | 뜻 |
|---:|---|---|
| 0 | `within` | 그 측정의 보고를 모두 견줬고 전부 범위 안입니다. 그 측정일지도 모르는 보고나, 센서가 스스로 알린 경보와 오류도 없습니다. |
| 2 | `exceeded` | 하나라도 범위를 벗어났습니다. 다른 문제가 함께 있어도 2입니다. |
| 3 | `incomplete` | 벗어난 값은 없지만 견주지 못한 보고가 있거나, 센서가 경보나 오류를 알렸습니다. |
| 3 | `not-checked` | 견줄 보고가 하나도 없습니다. |

결과에 나오는 이름의 뜻은 [결과 읽는 법](results.md#sensor)에 모았습니다. 견주지 못한 보고는 `NOT_COMPARED`가 건수와 함께 사건 ID와 이유를 다섯 개까지 알려 줍니다. 숫자가 없거나, 단위가 다르거나, 센서가 오류로 표시했거나, 최솟값이나 최댓값이 빠졌거나, 정한 기간 안에 쟀지만 사건 시각이 기간 밖이거나, 측정 종류의 이름을 알 수 없는 경우입니다. 센서가 알린 경보와 오류는 `SENSOR_REPORTED_ALARM`과 `SENSOR_REPORTED_ERROR`로 나옵니다. 센서가 오류라고 표시한 값은 쓰지 않고, 경보라고 표시한 값은 씁니다. `booleanValue: false`는 경보나 오류가 없다는 뜻으로 읽습니다. `--measurement`를 적지 않으면 다른 측정의 경보와, 숫자 없이 적힌 다른 표준 측정도 `incomplete`로 만듭니다. 문서에 측정이 여럿이면 적으세요.

**이름을 알 수 없는 측정도 견주지 못한 보고입니다.** `gs1:Temprature`처럼 표준에 없거나 접두사를 선언하지 않은 이름은 온도를 잘못 적은 것일 수 있습니다. 값이 범위 안이어도 `within`이 되지 않습니다. 철자를 고쳐 다시 실행하세요. 거래처가 따로 정한 이름이면 문서의 `@context`에 접두사를 선언하세요. 선언한 이름(`ext:DoorTemp`)은 다른 측정으로 봅니다. 다만 `https://gs1.org/vocab/Temperature`처럼 GS1의 주소인데 표준에 없는 이름은 회사가 따로 정한 이름일 수 없으므로 잘못 적은 것으로 셉니다. 온도의 한계 옆에 퍼센트로 적힌 값처럼, 표준의 [단위표](cbv.md#unit-table)에서 다른 측정에만 쓰는 단위이면 세지 않습니다. 이때는 `OTHER_MEASUREMENT`와 `UNKNOWN_SENSOR_TERM`만 나옵니다. `--target`과 `--baseline-from`은 판정을 내지 않습니다. 이름을 알 수 없는 측정에는 기준을 적용하지 않고 `REFERENCE_NOT_APPLIED`로 알립니다.

**측정하지 않은 시간은 종료 코드에 들어가지 않습니다.** 두 시간 동안 기록이 없어도 나머지 값이 범위 안이면 0입니다. 출하를 통과시키기 전에 `limitCheck.longestPause`(견준 값 사이의 가장 긴 공백), `TIME_GAP`, `reviewRequired`를 함께 보세요. `focus-online`은 처음 `warmup`개 표본 사이의 공백도 알려 줍니다.

`--ge-event-time`과 `--lt-event-time`은 측정 시각이 아니라 사건 시각으로 고릅니다. 도착해서 한꺼번에 올린 기록이면 그 사건 시각이 들어가도록 기간을 잡으세요. 어느 측정과 단위에 범위를 적용했는지는 `limitCheck.appliedTo`에 있습니다. 단위는 바꿔 계산하지 않습니다.

아래는 표본 36개짜리 합성 출하를 종류별로 100건씩 돌린 결과입니다. 정상은 4도, 높은 구간은 9도에서 12도 사이이며 짧게는 표본 1개, 길게는 20개 동안 이어집니다.

| `focus-online` | 처음부터 높음 | 내내 높음 | 중간에 높음 | 높은 적 없음(오경보) |
|---|---:|---:|---:|---:|
| 기준 없음 | 0 | 0 | 100 | 0 |
| `--min 2 --max 8` | 100 | 100 | 100 | 0 |
| `--target 4` | 95 | 100 | 100 | 0 |
| `--baseline-from` | 100 | 100 | 100 | 0 |

`--target`이 놓친 5건은 처음 6표본 가운데 약 절반만 높은 경우입니다. 이때는 잡음이 크다고 읽습니다. 기준 없음에서 처음부터 높은 100건 가운데 81건은 하락 경보만 나오고, 그 81건에 모두 `POSSIBLE_RECOVERY`가 나왔습니다. 나머지 19건은 `BASELINE_FROM_FIRST_SAMPLES`만 나옵니다.

늦게 온 표본은 `recordTime`이 있을 때만 알아냅니다. 이전 경보를 바꾸면 `LATE_SAMPLES` 경고와 함께 `prefixMonotonic`이 `false`가 됩니다. `--baseline-from`을 준 시계열이 `warmup`보다 짧은데 공백이 나왔을 때도 `false`입니다. 이유는 `prefixMonotonicReason`에 있습니다. 채점한 시계열이 없으면 `null`입니다.

<a id="sensor-noise"></a>
## v0.18.0 잡음과 오경보

v0.17.0까지 `focus-online`은 처음 6개 표본으로 잰 수준과 잡음을 정확한 값처럼 썼습니다. 그래서 잡음이 크거나 이웃한 값끼리 닮으면(자기상관) 오경보가 크게 늘었습니다. v0.18.0부터는 잡음 크기와 자기상관을 그때까지 도착한 표본에서 계속 다시 재고, 기준 수준의 불확실성만큼 점수를 낮춥니다. 점수의 뜻이 바뀌어 기본 임계값을 15에서 10으로 옮겼고, 결과의 `parameters.calculation`이 `focus-online/2`입니다. 이전 판의 점수와 견주지 마세요.

`npm run --silent benchmark:sensor -- --noise`로 재현합니다. 이탈이 없는 정규 잡음에서 경보가 하나라도 나온 출하의 비율과, 7표본 동안 온도를 올렸을 때 찾아낸 비율입니다. `focus-online`은 조건마다 2,000건, `knn`은 200건입니다.

| 표본 수 | 표준편차 | 자기상관 | 오경보 v0.17.0 | 오경보 v0.18.0 | 오경보 `knn` | +1.05도 탐지 v0.17.0 → v0.18.0 | +4.2도 탐지 v0.18.0 |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 36 | 0.12도 | 0 | 0.0% | 0.0% | 3.0% | 100.0% → 94.3% | 100.0% |
| 36 | 0.12도 | 0.8 | 2.1% | 0.0% | 6.0% | 100.0% → 83.5% | 100.0% |
| 36 | 0.3도 | 0 | 8.2% | 0.2% | 3.0% | 95.3% → 37.7% | 100.0% |
| 36 | 0.3도 | 0.8 | 47.2% | 0.6% | 6.0% | 93.7% → 34.0% | 99.4% |
| 36 | 0.5도 | 0 | 25.6% | 3.5% | 3.0% | 68.3% → 11.6% | 98.2% |
| 36 | 0.5도 | 0.8 | 74.0% | 5.5% | 6.0% | 78.0% → 17.8% | 93.3% |
| 144 | 0.12도 | 0 | 0.1% | 0.0% | 44.5% | 100.0% → 94.3% | 100.0% |
| 144 | 0.12도 | 0.8 | 11.7% | 0.0% | 52.0% | 100.0% → 83.5% | 100.0% |
| 144 | 0.3도 | 0 | 21.8% | 0.5% | 44.5% | 95.3% → 37.7% | 100.0% |
| 144 | 0.3도 | 0.8 | 91.3% | 1.1% | 52.0% | 93.7% → 34.0% | 99.4% |
| 144 | 0.5도 | 0 | 44.9% | 4.2% | 44.5% | 68.3% → 11.6% | 98.2% |
| 144 | 0.5도 | 0.8 | 96.0% | 7.3% | 52.0% | 78.0% → 17.8% | 93.3% |

오경보를 줄인 값은 작은 변화를 놓치는 것입니다. 잡음 0.3도에서 1.05도 오른 7표본은 세 번에 한 번꼴로만 찾습니다. 다음 경우에는 통계 신호에 기대지 말고 `--min`·`--max`를 쓰세요.

- 잡음의 표준편차가 0.5도를 넘거나, 찾으려는 변화가 잡음의 서너 배보다 작을 때.
- 제상처럼 정상인데도 온도가 주기적으로 오르는 냉장고. 두 방법 모두 제상을 이상으로 표시합니다. 제상이 세 번 넘게 되풀이된 기록이면 [`--periodic-defrost`](#periodic-defrost)로 뺄 수 있습니다.
- 표본이 100개를 넘는 기록에 `knn` 기본값을 쓸 때. 이탈이 없어도 절반쯤에서 경보가 나옵니다. k-NN의 기본값과 점수는 이번에 바꾸지 않았습니다.

<a id="source-audit"></a>
## v0.16.0 센서 출처와 점 관측 범위

`deviceID`가 없으면 같은 측정 유형·성분·단위여도 같은 기기로 가정하지 않습니다.
보고서의 `deviceID`가 메타데이터보다 우선합니다. 장소는 출처 검토 단서이며 기기 식별자가 아닙니다.
식별된 하나의 기기가 장소를 옮겨도 별도 기기로 나누지 않습니다. ID가 실제 기기의 것인지는 검증하지 않습니다.

구간 평균(`meanValue`만 있음)은 점 관측(`value`)과 다릅니다. v0.18.0부터는 최솟값, 최댓값, 백분위만 있는 보고도 같은 이유로 뺍니다. 구간만 있고 점 시각이 없는 값도
구간 끝이나 시작의 점으로 가정하지 않습니다. 시간은 보고서 시각, 메타데이터 시각, 구간이 없을 때의
사건 시각 순서로 정합니다. 사건 시각의 대용은 실제 계측 시각을 보증하지 않습니다.

제외된 수치 보고서는 `sourceAudit`의 건수와 최대 64개 위치 예시로 확인합니다.
`SENSOR_SOURCE_UNKNOWN`, `SENSOR_AGGREGATE_NOT_POINT`, `SENSOR_POINT_TIME_UNRESOLVED`가
동시에 해당할 수 있으므로 사유별 합은 제외 건수보다 클 수 있습니다. `reviewRequired:true`는
채점 가능한 다른 시계열이 있더라도 남습니다. `insufficient`는 어떤 점 시계열이라도 채점했는지의
기존 의미이며, 전체 관측 완전성을 뜻하지 않습니다. `prefixMonotonic`은 채점 대상 시계열에 한하며
시계열이 없으면 `null`입니다(v0.17.0까지는 `false`). 기존 경보는 원본으로 재계산하세요.

**v0.18.0부터 `--min`이나 `--max`를 주면 시계열에서 뺀 값도 하나하나 허용 범위와 견줍니다.** 견준 값은 검토할 것(`alerts`)이
아니라 알림(`notices`)으로 남습니다. 기기 번호가 없는 값 사이의 공백은 `TIME_GAP`으로 나오지 않으므로
`limitCheck.longestPause`를 보세요.

```sh
# 예제 파일에는 온도가 오른 구간이 있으므로 종료 코드 2
node scripts/epcis.cjs contracts sensorTraceAnomaly --file kits/full/examples/epcis/cold-chain-series.json --method focus-online --fail-on-review
```

JSON은 표준 출력에 남고, 검토 사유는 표준 오류로 알립니다. 선택 옵션 `--fail-on-review`는
이상 신호·표본 부족·출처 미확인 등 검토할 것이 있을 때 2로 종료합니다. 허용 범위를 주어 이미 2나 3으로 끝나는 실행은 그대로입니다. 물리적 부적합 판정은 아닙니다.

합성 대조군: 3°C와 8°C가 각각 일정한 별도 위치의 8점씩 총 16점. v0.15.0은 기기 ID가 없을 때
한 계열로 합쳐 FOCuS 변화점 1건을 냈습니다. v0.16.0은 16점 미채점 및 검토 필요로 표시합니다.
기기 ID가 각각 확인된 대조군은 두 계열/경보 0건, 같은 명시 기기가 장소를 옮기며 3→8°C로
변한 대조군은 한 계열/경보 1건입니다. 합성 실험이며 실제 현장 오경보율이나 개선율을 뜻하지 않습니다.

<a id="v0170-sensor"></a>
## 제상 주기 빼기, 두 센서 견주기, 구간으로 나누기

셋 다 옵션을 주었을 때만 합니다. **제품의 허용 범위를 알면 먼저 [`--min`과 `--max`](#sensor-reference)를 주세요.** 범위는 언제나 기록된 값과 견주므로 아래 옵션을 함께 써도 판정이 달라지지 않습니다.

```sh
# 예제에는 되풀이되는 주기가 없어 아무것도 빼지 않습니다
node scripts/epcis.cjs contracts sensorTraceAnomaly --file kits/full/examples/epcis/cold-chain-series.json --method focus-online --periodic-defrost
# 기기가 하나뿐이라 견주지 못했다고 알립니다
node scripts/epcis.cjs contracts sensorTraceAnomaly --file kits/full/examples/epcis/cold-chain-series.json --cross-sensor-drift
node scripts/epcis.cjs contracts sensorTraceAnomaly --file kits/full/examples/epcis/cold-chain-series.json --method pdrs-linear
```

<a id="periodic-defrost"></a>
### 제상 주기 빼기 (`--periodic-defrost`)

제상처럼 일정한 간격으로 되풀이되는 오르내림을 찾아 뺀 다음 이상을 찾습니다. 측정값이 18개 이상이고, 같은 주기가 세 번 이상이면서 보일 수 있던 네 번 가운데 세 번꼴로 나타났을 때만 뺍니다. 뺀 주기는 `PERIODIC_CYCLE_REMOVED`로, 판단하기에 값이 모자란 기록은 `PERIODIC_CYCLE_NOT_JUDGED`로 알립니다.

**무엇이 되풀이되는지는 이 도구가 모릅니다.** 두 시간마다 열리는 문이나 밤마다 멈추는 냉장고도 주기로 보고 뺍니다. 알림의 `highest`(그 주기 안에서 기록된 최고값)가 제상으로 볼 만한 온도인지 확인하세요. 몇 번 되풀이되기 전에 끝난 짧은 기록에서는 제상이 그대로 이상으로 나옵니다. 제상을 시작하는 시각이 들쭉날쭉해도 그렇습니다. 시작이 20분까지 흔들리는 합성 기록에서는 오경보의 절반 넘게 남았습니다. 주기를 찾을 때 기록 전체를 보므로 `prefixMonotonic`은 `false`입니다.

<a id="cross-sensor"></a>
### 두 센서 견주기 (`--cross-sensor-drift`)

센서를 둘 이상 달았을 때 두 기기의 값이 서로 벌어졌는지 봅니다. 같은 사건에 적혔거나, 같은 물건과 함께 있거나, 같은 장소에 있던 동안의 값만 견줍니다. 화물에 실린 기기가 도착할 때 그동안 잰 값을 한꺼번에 적었으면 그 장소에서 잰 것이 아니므로, 같은 물건이나 같은 사건으로만 이어 봅니다. 그동안의 값이 기기마다 네 개 이상 있어야 합니다. 결과는 `crossSensorAudit`에 있습니다.

| `status` | 뜻 |
|---|---|
| `consistent` | 함께 있던 동안 차이가 한계보다 작습니다. |
| `single_device_drift` | 두 기기의 값이 한계 이상 벌어졌습니다. 처음부터 일정하게 다른 것도 들어갑니다. `SINGLE_DEVICE_DRIFT`로 알립니다. 어느 기기가 맞는지는 이 값으로 알 수 없습니다. |
| `corroborated_excursion` | 두 기기가 함께 같은 방향으로 평소 수준을 벗어났습니다. |
| `not_judged` | 판단할 한계가 없습니다. 온도가 아닌 측정에는 `--drift-threshold`를 주어야 합니다. |
| `insufficient_overlap` | 함께 있던 동안의 값이 모자랍니다. |

한계는 섭씨와 켈빈에서 1.5도, 화씨에서 2.7도이고 `--drift-threshold`로 바꿉니다. 한 기기가 다른 기기의 두 측정 사이에서만 벌어졌으면 차이로 세지 않고 `APART_BETWEEN_READINGS`로 알립니다. 10분마다 재는 기기가 본 짧은 문 열림을 한 시간마다 재는 기기는 놓칠 수 있기 때문입니다. 견주지 못한 기기는 `DEVICES_NOT_COMPARED`로, 일부만 견준 기기는 `COMPARED_IN_PART`로 알립니다. 이 알림이 있는 기기를 '벌어지지 않았다'고 읽지 마세요.

<a id="pdrs-linear"></a>
### 구간으로 나누기 (`--method pdrs-linear`)

기록을 평소보다 높거나 낮은 구간으로 나눕니다. 평소 수준을 기록 전체의 중앙값으로 잡으므로 다음은 찾지 못합니다.

- 절반 넘게 높았던 기록. 오히려 정상이던 구간이 낮다고 나옵니다.
- 천천히 오르는 온도. 여섯 시간 동안 4도에서 20도로 고르게 오르는 합성 기록은 `knn`과 `focus-online`도 찾지 못했고, `--min`과 `--max`를 주어야 나왔습니다.

`knn`에서만 쓰는 옵션(`--k`, `--window-size`, `--step`, `--distance` 등)을 함께 주면 1로 끝납니다.

### 벤치마크 결과

[위와 같은](#v0140-focus) 합성 출하 12건(이탈 4건)에서 잰 값입니다. 다른 여섯 방법의 수치는 그대로입니다.

| 방법 | 임계값 | 이탈 탐지 | 경보 | 그중 오경보 | 정밀도 | 출하당 오경보 |
|---|---:|---:|---:|---:|---:|---:|
| `focus-periodic-defrost` (`focus-online`에 `--periodic-defrost`) | 10 | 4/4 | 4 | 0 | 1.0 | 0 |
| `pdrs-linear` | 2.5 | 4/4 | 10 | 6 | 0.4 | 0.5 |

`pdrs-linear`의 오경보 6건은 모두 제상입니다. 이 자료의 제상은 모두 정확히 표본 12개마다 한 번이고, 제상과 이탈이 한 출하에 함께 있는 경우가 없습니다. 실제 냉장고에서도 이렇다는 뜻이 아닙니다.

`vusMetrics`는 임계값 하나가 아니라 여러 임계값과 경계의 여유를 함께 보는 지표([Paparrizos 외, PVLDB 2022](https://doi.org/10.14778/3551793.3551830))입니다. 이탈이 있는 4건에서 VUS-ROC와 VUS-PR은 `rolling-median-mad` 0.80과 0.57, `focus-online` 0.84와 0.73, `focus-periodic-defrost` 0.82와 0.71, `pdrs-linear` 0.77과 0.71입니다. 셈이 [논문과 다르므로](references.md#evidence-v0170), 다른 곳에서 낸 VUS 값과 비교할 수 없습니다. 이 4건에는 제상이 없어 `--periodic-defrost`의 효과는 여기서 보이지 않습니다.

<a id="v0200-thermal"></a>
## v0.20.0 콜드체인 Arrhenius MKT, 기기 교체, 데이터 품질 게이트

모두 옵트인 옵션이며, 생략하면 `sensorTraceAnomaly` 기본 출력은 v0.19.0과 같습니다.

```sh
# 예제에는 8°C 초과 구간이 있어 종료 코드 2
node scripts/epcis.cjs contracts sensorTraceAnomaly --file kits/full/examples/epcis/cold-chain-series.json --min 2 --max 8 --uom CEL --mkt --dq-gate  # 종료 코드 2
```

- **Arrhenius MKT와 누적 이탈 예산 (`--mkt`)**: Haynes (1971) 및 USP `<1079.2>` 표준 활성화 에너지(기본 `--ea-kj 83.144` kJ/mol)로 등가중(`equalWeightMkt`)과 시간 가중(`timeWeightedMkt`) 평균 동역학 온도를 계산합니다. `--min`·`--max`와 함께 쓰면 누적 이탈 시간(분)과 도·시간(degree-hours)을 집계하며, `--mkt-max` 또는 `--max-excursion-minutes`를 넘으면 `MKT_LIMIT_EXCEEDED`·`EXCURSION_BUDGET_EXCEEDED`(종료 코드 2)를 반환합니다.
- **미관측 공백 중도절단 가드 (`MKT_GAP_CENSORED`)**: `timeGapFactor`를 초과하는 미관측 공백은 절대 선형 보간하지 않고 제외하며, 공백이 존재하면 `--mkt-max`를 넘지 않아도 `verdict: "within"` 대신 `incomplete`(종료 코드 3)로 보류합니다. MKT는 만성적 일탈 구간의 허용이나 규제 안정성 인증을 대체하지 않습니다.
- **기기 교체 불연속·드리프트 발산 감사 (`--device-switch-audit`)**: 동일 측정 유형 내에서 `deviceID`가 바뀌는 전환 경계의 중앙값 단계 불연속(`DEVICE_SWITCH_STEP_DISCONTINUITY`)과 동시 가동 겹침 구간의 Theil-Sen 기울기 발산(`DEVICE_SWITCH_DRIFT_DIVERGENCE`)을 점검합니다. 호환 단위(`CEL`↔`FAH` 등)는 `unit-convert.cjs`로 자동 환산해 단위 전환에 따른 오경보를 줄입니다.
- **보조 데이터 품질 스트림 게이트 (`--dq-gate`)**: `sensorReport.exception`(`ALARM_CONDITION`, `ERROR_CONDITION`)과 교정 메타데이터 누락 건수를 집계해 `dqGate`와 `SENSOR_DQ_FLAGGED_EPOCHS` 경고로 분리합니다. 근거 문헌은 [참고문헌](references.md#evidence-v0200)에 있습니다.

<a id="v0210-attribution"></a>
## v0.21.0 의사결정 목적 프리셋, 이상 근거 귀속, 계측기 출처 PROV-JSON

모두 옵트인 옵션이며, 생략하면 `sensorTraceAnomaly` 기본 출력은 v0.20.0과 같습니다.

```sh
node scripts/epcis.cjs contracts sensorTraceAnomaly --file kits/full/examples/epcis/cold-chain-series.json --method focus-online --objective alert --evidence-attribution
node scripts/epcis.cjs contracts sensorTraceAnomaly --file kits/full/examples/epcis/cold-chain-series.json --format prov-json
```

- **의사결정 목적 프리셋 (`--objective alert|segment|score`)**: `alert`(조기 경보 우선), `segment`(구간 경계 국소화 우선), `score`(연속 심각도 순위화 우선)에 따라 `--threshold`를 생략했을 때만 보수적 프리셋 임계값을 적용하고 `decisionObjective` 블록에 선택 근거를 기록합니다. `--threshold`를 직접 주면 사용자가 지정한 값이 우선합니다.
- **규칙별 근거 귀속·기지 이상 대조 (`--evidence-attribution`, `--known-anomalies`)**: 모든 탐지 이상 항목에 `evidenceAttribution` (`rule`, `value`, `threshold`, `baseline`, `score`, `unit`, `events`)과 최상위 `attributionSummary`를 첨부합니다. `--known-anomalies known.json`을 넘기면 이미 검토한 이상(`knownMatched`)과 신규 이상(`novelCount`)을 구분합니다.
- **계측기·교정 출처 PROV-JSON (`--format prov-json`)**: `sensorTraceAnomaly` 결과를 W3C PROV-JSON으로 내보내면서 `sensorMetadata`/`sensorReport`의 `deviceID`, `deviceMetadata`, `dataProcessingMethod`, `bizRules`를 `prov:Agent`(`tool:instrument_*`)와 `prov:Entity`(`tool:calibration_*`) 노드로 연결합니다. 근거 문헌은 [참고문헌](references.md#evidence-v0210)에 있습니다.
