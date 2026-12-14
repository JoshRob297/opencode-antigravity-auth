# Changelog

## 2.9.29 — final release (archived)

**This is the last release. The project is archived and not recommended for use.**

### Why

- Google suspended, banned, or forced interactive verification on the accounts used through
  this proxy. Measured across the testing pool: `joshuaadair.hr` was suspended on 2026-11-25
  (later reinstated) and forced verification on 2026-12-12; `hrjoces22` was suspended on
  2026-12-04 and never reinstated; only `florecitadelcampo.gtz` stayed clean.
- Using an unofficial proxy for Antigravity violates Google's Terms of Service, and the
  enforcement is account-level. A signature that matches `agy` lowers the fingerprint, but it
  cannot make the traffic indistinguishable from a human using the official client.
- Google now offers Antigravity models through **Ultra plans in OpenCode**, and an official
  integration is expected. Keeping a competing proxy in the loop only adds risk.

### What remains

- The code, docs and release artifacts stay public as a reference: the client contract, the
  Cloud Code request shape, the quota buckets, and the failure modes (ToS suspension,
  verification, `MODEL_NOT_IN_PLAN`, entitlement placeholders) are documented.
- No further releases, fixes, issues or pull requests.

## 2.9.28

### Changed

- **Firma del CLI actualizada a agy 1.5.30.** El auto-updater publica `1.5.30` y el binario
  local ya la reporta con `cl=1042669935` (leido de una peticion autenticada real). El plugin
  emite ahora esa pareja; las anteriores (`1.5.24`, `1.5.22`, `1.5.18`...) quedan como respaldo.
  Tambien se verifico que 1.5.30 sigue enviando `thinkingLevel` en mayusculas y `xhigh` como
  `100`, que el plugin ya replicaba desde 2.9.24.

### Verified

- Captura viva de agy 1.5.30: UA `antigravity/cli/1.5.30 (... cl=1042669935 ...)`, modelo
  `gemini-4-neon-medium`, `thinkingConfig` con enum en mayusculas.
- Peticiones vivas con la firma nueva: `gemini-4-neon` -> HTTP 200 (`modelVersion:
  gemini-4-neon`) en `joshuaadair.hr`; Hydrogen y 3.8 Flash siguen en 200 en
  `florecitadelcampo.gtz`.

## 2.9.27

### Fixed

- **Un 403 "Verify your account to continue" se contaba como rate limit en v2.** El adaptador
  solo manejaba suspensions ToS y `MODEL_NOT_IN_PLAN`; la verificacion caia en el camino generico
  de 403, ponia un cooldown de 60s y cada reintento lo renovaba. El usuario veia la cuenta como
  "rate-limited" con una cuenta regresiva nueva aunque el problema fuera verificacion. Ahora el
  adaptador detecta el 403, persiste `verificationRequired` / `verificationRequiredReason` /
  `verificationUrl`, deshabilita la cuenta, registra un error (no un 429) y rota sin cooldown.
  (Medido 2026-12-12: `joshuaadair.hr` respondia 403 "Verify your account to continue" en todos
  los modelos.)
- **Una cuenta pendiente de verificacion seguia elegible si el archivo decia `enabled: true`.** El
  constructor del `AccountManager` ahora la saca de rotacion igual que una suspension, y
  re-habilitarla explicitamente limpia la marca.
- **El motivo bloqueado no mostraba la URL de verificacion.** `getAllBlockedReasons` ahora incluye
  el `verificationUrl` guardado, y el nuevo comando `/antigravity-verify` lista las cuentas
  pendientes y sus enlaces. `/antigravity-verify clear` las reactiva despues de verificar.

### Verified

- `joshuaadair.hr` (403 de verificacion en todos los modelos) paso a `enabled=false` +
  `verificationRequired=true` con su URL guardada, sin renovar el cooldown de 60s.
- `florecitadelcampo.gtz` sigue sirviendo `gemini-4-hydrogen` y `gemini-3.8-flash` con HTTP 200;
  `gemini-4-neon` ya no se ofrece porque la unica cuenta con ese id esta bloqueada y el plan
  responde `MODEL_NOT_IN_PLAN`.
- Tests: 56 suites, 1,330 pass, 25 todo.

## 2.9.26

### Fixed

- **Adjuntos multimodales, pensamiento y streaming incremental en Interactions.**
  - `translateInteractionsBody` ahora traduce `image`, `audio`, `video` y
    `document` a `inlineData` / `fileData` (antes solo reconocia `inline_data`
    y `media`, descartando imagenes y PDFs en OpenCode 2.4.4).
  - Se preservan los turnos `thought` (con `thoughtSignature`) y la `signature`
    en `function_call`, y los `function_result` con `result` en arreglo se
    normalizan en texto en lugar de esparcir llaves numericas (`"0"`, `"1"`).
  - `cloudCodeStreamToInteractionsStream` traduce linea a linea con
    `TransformStream` en el adaptador v2, recuperando streaming real en la TUI
    en lugar de esperar la respuesta completa en memoria.

## 2.9.25

### Fixed

- **`Interactions step.stop without step.start` abortaba sesiones enteras.** El
  traductor de `cloudCodeSseToInteractionsSse` mantenia abiertos a la vez un paso
  `thought` y un paso `model_output`, y ademas arrancaba un `function_call` en el
  mismo indice sin cerrar el pensamiento previo. OpenCode 2.4.4 indexa los pasos
  abiertos y descarta el turno completo en cuanto llega un `step.stop` cuyo indice
  nunca se abrio (o ya se cerro), asi que cualquier respuesta con pensamiento
  seguido de texto o de una llamada a herramienta moria con
  `AI.Error.InvalidProviderOutput`. Ahora solo hay un paso de streaming abierto por
  vez: `closeThought()`/`closeText()` cierran el paso vigente antes de abrir el
  siguiente y cada indice se detiene una sola vez.

## 2.9.24

### Fixed

- **OpenCode 2.4.4 usa la API Interactions y el plugin no la conocia.** La version
  nueva dejo de llamar a `/v1beta/models/<id>:streamGenerateContent` y empezo a
  postear a `/v1beta/interactions` con otro formato de body (`input`,
  `system_instruction`, `generation_config`) y otro protocolo de stream
  (`event_type`: `interaction.created`, `step.start/delta/stop`,
  `interaction.completed`). El plugin no reconocia esa URL, reenviaba la peticion
  intacta y Google respondia `403 ACCESS_TOKEN_SCOPE_INSUFFICIENT`, porque un token
  OAuth de Antigravity no sirve contra la API nativa de Gemini. Ahora
  `prepareAntigravityRequest` traduce la peticion y `cloudCodeSseToInteractionsSse`
  traduce la respuesta de vuelta, asi que todos los modelos vuelven a responder
  dentro de OpenCode 2.4.4.
- **El flujo de herramientas se quedaba en bucle.** Tres defectos encadenados: los
  `function_call`/`function_result` de Interactions llegan como entradas de primer
  nivel y no dentro de `content` (se perdian, asi que el modelo nunca veia el
  resultado); el turno se cerraba como `completed` en vez de `requires_action`, con
  lo que OpenCode trataba el tool call como respuesta final; y `arguments` viajaba
  como string y ademas duplicado en un `arguments_delta`, rompiendo el parseo. Con
  los tres corregidos, una tarea real (`lee f.txt`) lee el archivo y responde su
  contenido.

## 2.9.23

### Fixed

- **El pool entero parecía sin cuota: era un guard del backend sobre el system
  prompt.** OpenCode inyecta `You are opencode, an interactive CLI tool...` en
  `systemInstruction`. Medido el 2026-12-04 contra `gemini-4-hydrogen`: esa frase
  exacta devuelve **429 "Resource has been exhausted"**, mientras `You are an
  opencode agent` devuelve **200** con el mismo body byte a byte. No es cuota: es un
  guard de identidad. Como cada petición reintentaba, el 429 se re-marcaba y las
  tres cuentas aparecían `rate-limited` con un contador de ~54 s que nunca expiraba,
  aunque las peticiones directas seguían respondiendo 200.
  `neutralizeBlockedSystemInstructionLiterals` ahora reescribe la frase a la forma
  aceptada, igual que ya hacía con `tools.opencode.session_move`.
- **Un 429 de un endpoint no implica cuota agotada.** `cloudcode-pa` (prod) responde
  429 para la misma petición que `daily-cloudcode-pa` sirve con 200. El bucle v1
  ahora prueba los endpoints restantes antes de marcar la cuenta como limitada.

## 2.9.22

### Fixed

- **Un 403 `MODEL_NOT_IN_PLAN` se trataba como rate-limit renovable.** Cuando el
  plan de la cuenta no incluye el modelo (p. ej. `MODEL_NOT_IN_PLAN: Gemini 4 Neon
  available in Pro and above plans`), el plugin marcaba 60 s de cooldown. Esperar no
  concede el modelo, y como cada reintento volvía a marcarlo, la cuenta aparecía
  siempre "rate-limited con 54s restantes" y el modelo nunca llegaba a pedirse.
  Ahora se clasifica como exclusión permanente de ese modelo: la cuenta rota sin
  cooldown y sigue sirviendo los modelos que sí tiene. `isModelNotInPlan` centraliza
  la detección y no confunde cuota con plan.
- **El resumen de pool bloqueado contaba cuentas que solo carecían del modelo.** Ya
  en 2.9.21 se distinguía `no entitlement`; ahora además el cooldown falso deja de
  enmascarar al titular del grant, así que el mensaje dice qué cuenta puede servirlo
  de verdad.

## 2.9.21

### Fixed

- **El error de "pool bloqueado" culpaba a la cuota cuando faltaba entitlement.** Al
  pedir un modelo con grant (p. ej. `antigravity-gemini-4-neon`) con una sola cuenta
  con acceso, el mensaje decía "todas tus cuentas tienen la cuota agotada" y marcaba
  las cuentas sin el modelo como `temporarily unavailable`. Esperar un reseteo no
  arregla nada en una cuenta que nunca tuvo el modelo. `getAllBlockedReasons` ahora
  distingue tres estados: `available`, `no entitlement for this model` y
  `quota/rate-limited`; el resumen solo lista lo que realmente bloquea.
- **Una cuenta disponible se reportaba como `temporarily unavailable`.** El fallback
  de `getAllBlockedReasons` se alcanzaba también cuando ninguna condición de bloqueo
  aplicaba, así que la cuenta que el selector acababa de elegir aparecía como caída
  en el mismo mensaje que decía que todo estaba bloqueado.

## 2.9.20

### Fixed

- **El reporte de instalación listaba modelos retirados.** El mensaje que se imprime
  tras configurar Antigravity con OAuth decía que había disponibles
  `antigravity-claude-sonnet-4-6`, `antigravity-claude-opus-4-6-thinking` y
  `antigravity-gpt-oss-120b-medium`, los tres retirados en 2.9.19. Ahora apunta a
  Hydrogen (default), 3.8 Flash, Neon/Carbon y Claude Sonnet/Opus 5.5.

## 2.9.19

### Removed

- **Modelos retirados fuera del catálogo.** Google quitó Claude 4.6 (Sonnet y
  Opus), GPT-OSS 120B y Gemini 4 Argon de Antigravity; el selector oficial
  (<https://antigravity.google/docs/models>, verificado el 2026-12-04 contra la
  App v2.38.0) ya no los lista y el backend responde `404` o un `200` cuyo único
  texto es un aviso de retiro. Dejaron de registrarse: `OPENCODE_MODEL_DEFINITIONS`
  queda en `antigravity-gemini-4-hydrogen` y `antigravity-gemini-3.8-flash`, y
  `KNOWN_ANTIGRAVITY_MODEL_SPECS` conserva Hydrogen, 3.8 Flash, Neon, Carbon,
  Sonnet 5.5 y Opus 5.5. El picker ya no ofrece cosas muertas.
- **Argon fuera del inventario.** Respondía `404` en las cuentas medidas y su grant
  ya no resuelve; Google lo consolidó en Neon.

### Docs

- `README.md` y `README.es.md`: la sección "Qué cambia este fork" / "What this fork
  changes" y "Qué obtienes" resaltaban el catálogo viejo (Claude 4.6, GPT-OSS). Ahora
  destacan los modelos vivos -Hydrogen y 3.8 Flash universales, Neon / Carbon /
  Claude 5.5 con grant- y nombran los retirados solo como retirados. La tabla de
  modelos y el bloque de configuración manual se reescribieron con el catálogo real.
- `docs/ANTIGRAVITY_API_SPEC.md`: nueva sección "Deprecated and retired models" con
  el estado medido de cada id retirado y la fuente oficial, más el aviso de que el
  retiro llega con **HTTP 200**, no con un status de error.

### Verified

- Discovery sobre el pool vivo sigue detectando Neon, Carbon, Sonnet 5.5 y Opus 5.5
  con sus variantes correctas.
- Tests: 55 suites, 1,296 pass, 25 todo.

## 2.9.18

### Fixed

- **`verify-live` daba falso verde en modelos retirados.** El backend sigue
  respondiendo `200` para ids decomisionados: `claude-sonnet-4-6` devuelve `200`
  cuyo unico texto es "Claude Sonnet 4.6 is no longer available. Please switch to
  Claude Sonnet 5.5.". El script trataba cualquier `200` como sano, asi que
  reportaba `9/9 checks passed` con tres de los cinco modelos curados inservibles.
  Ahora un `200` cuyo texto traiga aviso de retiro se reporta como `DEAD` y cuenta
  como fallo. La lista por defecto sondea `gemini-3.8-flash-tiered` (el id vigente
  desde el rename del 2026-12-04) en vez del retirado `gemini-3.8-flash-high`.
  Medido: `8/9` con el `DEAD` visible, donde antes salia un `9/9` limpio.

## 2.9.17

### Fixed

- **Gemini 3.8 Flash estaba roto: el backend retiro los ids por tier.** El 2026-12-04
  `gemini-3.8-flash-{low,medium,high}` pasaron a responder `404 NOT_FOUND`; el modelo se
  sirve como un unico `gemini-3.8-flash-tiered` y el nivel viaja en
  `generationConfig.thinkingConfig.thinkingLevel`. `resolveAntigravityGemini38FlashBackendModel`
  ahora devuelve ese id unico (los sufijos `-low/-medium/-high` de entrada siguen
  resolviendo, solo cambia el id de salida). Medido en cuenta viva: `-tiered` responde `200`
  en los tres niveles con `thoughtsTokenCount` real (`-`, `273`, `415`).
- **`providerOptions` se filtraba al backend.** En el camino de body plano (el que usa
  OpenCode) y en el de body ya envuelto, el objeto `providerOptions` de OpenCode llegaba
  al request y el backend rechazaba todo con `400 Invalid JSON payload received. Unknown
  name "providerOptions"`. Ya se elimina en ambos caminos; el variant se sigue leyendo
  antes de borrarlo.
- **Un body ya envuelto perdia la variante de pensamiento.** Cuando el payload llegaba como
  `{project, request}`, el nivel solo viajaba en el sufijo del id del backend. Al dejar de
  existir ese sufijo, la variante se perdia en silencio. Ahora se escribe en
  `generationConfig.thinkingConfig`.
- **La sonda de `verifyAccountAccess` usaba un id muerto.** Verificaba con
  `gemini-3.8-flash-low`, que responde `404` desde el 2026-12-04, y por tanto reportaba
  fallo en cuentas perfectamente sanas. Ahora usa `gemini-3.8-flash-tiered`.

### Added

- **Auto-retest de cuentas suspendidas por ToS.** El 403 "violation of Terms of Service" se
  marcaba como suspension y no expiraba nunca: una cuenta que Google ya habia
  reinstaurado seguia fuera de rotacion hasta editar `antigravity-accounts.json` a mano
  (observado el 2026-12-04 con una cuenta suspendida el 2026-11-25 que respondia `200` en
  todos los modelos). `src/plugin/suspension-retest.ts` la reintenta cuando el pool se
  agota: como maximo un probe por cuenta cada 6 h, y solo un `200` cuyo cuerpo demuestre
  que el backend sirvio el turno limpia la marca (en memoria y en disco). Un 403, un 401,
  un 5xx o un timeout dejan la cuenta exactamente como estaba. Avisa con un toast cuando
  una cuenta vuelve.
- **Encoding de `thinkingLevel` igual al del CLI.** `agy` 1.5.24 envia el enum en
  mayusculas (`"HIGH"`, `"MEDIUM"`) y codifica `xhigh` como el numero `100`, no como
  string. El plugin ahora emite ese mismo formato en los caminos de body plano y envuelto.

### Changed

- **Firma del cliente CLI: `1.5.24` / `cl=1035940972`.** La tabla
  `ANTIGRAVITY_CLI_BUILDS` suma `1.5.24` y `1.5.22`. Ojo: desde 1.5.19 el `cl` del
  User-Agent ya **no** coincide con el numero del artefacto de release
  (`1.5.24-5270640559783936` reporta `cl=1035940972`); hay que leerlo de una peticion
  autenticada real.

### Docs

- `docs/ANTIGRAVITY_API_SPEC.md`: tabla de version/`cl` al 1.5.24, aviso del desacople con
  el artefacto, 3.8 Flash como id tiered, encoding de `thinkingLevel` medido, y estado
  real de los modelos curados. Claude 4.6 (Sonnet y Opus) y GPT-OSS 120B responden
  `200` con "no longer available" o `404` segun la cuenta: se documentan como
  decommissioned, se mantienen registrados por compatibilidad de configuracion.
- `docs/AGY-CONTRACT.md`, `docs/MODEL-VARIANTS.md` y `README.md` sincronizados con la
  captura de 1.5.24.

### Verified

- `verify-live --all`: 9/9 checks en las 3 cuentas vivas.
- `gemini-4-hydrogen` low/medium/high/xhigh y `gemini-3.8-flash` low/medium/high: `200`.
- Auto-retest end-to-end simulando las 3 cuentas suspendidas: las 3 se reinstauran.
- Tests: 55 suites, 1,299 pass, 25 todo.

## 2.9.16

### Fixed

- **Se filtraba `antigravity-gemini-4-hydrogen-sonar` en discovery.** En los logs y binario de
  `agy`, `gemini-4-hydrogen-sonar` es un monitor interno de seguridad (`LLM Monitor
  severe_internal_risks_agy` / Policy Guardian) que nunca aparece en el selector de usuario. Ademas
  `model_discovery` solo leia la lista cruda `models`, sin reflejar `agentModelSorts`. Ahora
  discovery usa `agentModelSorts` cuando viene en `fetchAvailableModels` y bloquea explicitamente
  `-sonar`, `worker-agy` y `gemini-pro-orchestrator*` para comportarse como espejo estricto de
  `agy` CLI.
- **Gemini 4 no enviaba `thinkingConfig` en la peticion.** `request.ts` e `isThinkingCapableModel()`
  solo reconocian `gemini-3` y `gemini-2.5`, asi que `gemini-4-hydrogen/argon/carbon/neon` salian
  sin `thinkingConfig` (al contrario de `agy` CLI). Ahora envian `thinkingConfig: {
  includeThoughts: true, thinkingLevel }` para `low`, `medium`, `high` y `xhigh`, sin filtrar
  `thinkingLevel` hacia Claude 5.5.
- **Limites desactualizados frente a la respuesta real del backend.** Se corrigio
  `antigravity-gpt-oss-120b-medium` de `8,192` a `32,768` de salida, se agrego
  `antigravity-gemini-4-hydrogen` (`1M / 262k`, hasta `xhigh`) al catalogo base, y se registro la
  tabla de referencia `KNOWN_ANTIGRAVITY_MODEL_SPECS` medida en la cuenta con acceso completo
  (`neon`, `carbon`, `argon`, `hydrogen`, `claude-*-5-5` `1M / 128k`). Los modelos con grant siguen
  apareciendo solo cuando una cuenta activa (no suspendida) los tiene.
- **Discovery tras conectar cuenta nueva en v2.** Al completar OAuth (`opencode auth login`),
  el adaptador vuelve a descubrir modelos y recarga `context.model` sin requerir reinicio.

### Verified

- Prueba viva contra `hrjoces22`: `gemini-4-hydrogen` en `low`, `high` y `xhigh` emitio
  `thinkingConfig` correcto y devolvio HTTP 200 con `thoughtsTokenCount` medido (`122`, `109`,
  `233` tokens).
- Discovery vivo sobre el pool activo (`florecitadelcampo.gtz`, `hrjoces22`): cero modelos
  espurios (`-sonar` ausente), cuentas suspendidas excluidas.
- Tests: 53 suites, 1,275 pass, 25 todo.

## 2.9.15

### Added

- **Aviso de drift de la firma del CLI.** `antigravity_stats` imprime ahora
  `CLI SIGNATURE: <version> | cl=<build>` y, cuando el auto-updater anuncia una
  version cuyo build id no esta en la tabla, agrega `updater reports X; add its
  build id to ANTIGRAVITY_CLI_BUILDS`. Tambien queda un `warn` y una linea en el
  debug log. Antes el desfase era invisible: el plugin seguia emitiendo la pareja
  vieja sin decir nada.
- **Suspension acotada por familia.** Si el 403 nombra una familia ("Claude models
  are suspended"), el plugin escribe `suspendedFamilies` y saca solo esa familia de
  rotacion; la cuenta sigue sirviendo la otra. Sin familia explicita se mantiene el
  comportamiento conservador: cuenta completa deshabilitada. El reporte de cuota
  muestra `(suspended: claude)` y el menu `[suspended: claude]`.
- **Prueba de humo viva.** `script/verify-live.ts` (`npm run verify:live`) refresca
  el token de las cuentas reales, resuelve el proyecto y comprueba la firma actual
  contra el backend. Un `404` se trata como "sin entitlement"; `401`/`403`/`5xx`
  fallan. Manual, nunca en CI.
- **Test de contrato en CI.** `src/plugin/contract.test.ts` fija las seis claves del
  body, la forma de `requestId`, el UA firmado y la ausencia de
  `x-goog-api-key`/`x-goog-user-project`/`x-goog-api-client`/`client-metadata`.

### Fixed

- **El proyecto administrado resuelto no se guardaba.** `ensureProjectContext`
  devolvia `aicode-consumers` en memoria, pero el JSON de la cuenta seguia con
  `managedProjectId: null`, asi que cada sesion volvia a llamar `loadCodeAssist`.
  Ahora se persiste en la cuenta (nunca el fallback compartido) y se guarda a disco.

### Verified

- `npm run verify:live` sobre `florecitadelcampo.gtz`: `gemini-3.8-flash-high` 200,
  `gemini-4-hydrogen-high` 200, `claude-sonnet-4-6` 200.
- Tests: 53 suites, 1,268 pass, 25 todo.

## 2.9.14

### Fixed

- **La firma de cliente se quedo en 1.5.17.** El auto-updater de agy ya publica `1.5.18` y la
  captura de una sesion autenticada muestra `cl=1030252320`, pero la tabla de builds no conocia esa
  pareja, asi que el plugin seguia emitiendo la anterior. Ahora la tabla incluye
  `1.5.18 -> 1030252320` y el fallback es esa misma version.
- **`requestId` no tenia la forma del CLI.** Pasaba `agent-<uuid>`; el cliente oficial manda
  `agent/<conversacion>/<ms-del-turno>/<turno>/1`. Se alinea al formato real.
- **La deteccion de suspension dependia de dos frases exactas.** Se agregan las variantes
  `account has been suspended` / `disabled this account`, manteniendo los 403 de IAM a nivel de
  proyecto como reintentables. Cualquier 403 que no matchee queda en el debug log con un preview del
  cuerpo, para diagnosticar una redaccion nueva sin proxy.

### Verified

- Captura viva de agy 1.5.18 autenticado: headers `host`, `user-agent`, `content-length`,
  `authorization`, `content-type`, `accept-encoding: gzip`; sin `x-goog-api-client`, sin
  `client-metadata` y sin `x-goog-user-project`. El plugin ya coincide en lo importante.
- Body del CLI: `project`, `requestId`, `request`, `model`, `userAgent`, `requestType`; el plugin
  emite las mismas claves con los mismos valores.
- Con la firma nueva y el endpoint primario del CLI (`daily-cloudcode-pa.googleapis.com`):
  `gemini-3.8-flash-high`, `gemini-4-hydrogen-high` y `claude-sonnet-4-6` devuelven HTTP 200.
- Diferencia conocida y sin efecto medido: el plugin envia `Accept: text/event-stream` y un
  `accept-encoding` mas amplio que `gzip`. No se toco para no cambiar el comportamiento de streaming.

## 2.9.13

### Fixed

- **Un 403 por suspension de cuenta contaba como un fallo reintentable.** Cuando Google responde
  `This service has been disabled in this account for violation of Terms of Service`, el plugin
  reintentaba el mismo modelo, dejaba la cuenta en la rotacion y seguia intentando en cada request.
  Ahora el 403 se reconoce como suspension permanente: la cuenta se deshabilita, se sale de la
  rotacion y ya no se reintenta. El estado (`suspended`, `suspendedAt`, `suspendedReason`) se
  persiste, y una cuenta suspendida sigue fuera aunque el archivo diga `enabled: true`. Re-habilitarla
  a mano limpia la marca.
- **La suspension no se veia en ningun reporte.** `antigravity_stats` muestra `SUSPENDED`,
  `antigravity_quota` muestra `(suspended)` y `USABLE no`, y el menu la marca `[suspended: ToS]`.
  Antes la cuenta suspendida seguia apareciendo con 100% de salud y `USABLE yes`, porque el resumen de
  cuota responde igual para una cuenta bloqueada.
- **La firma de cliente del CLI estaba desactualizada.** Se actualizo la pareja version/build a la que
  publica agy 1.5.17 (`cl=4823843970351104`, tomado del artefacto
  `antigravity-cli/1.5.17-4823843970351104/linux-x64/cli_linux_x64.tar.gz`).

### Verified

- Peticiones vivas con la firma nueva: `gemini-3.8-flash-low`, `gemini-3.8-flash-high` y
  `claude-sonnet-4-6` devuelven HTTP 200 con `modelVersion` correcto en dos cuentas.
- Una cuenta que solo fallaba con `Requested entity was not found` volvio a servir trafico normal: el
  404 era del modelo pedido, no del proyecto.

## 2.9.12

### Fixed

- **La version del CLI y su `cl` viajaban separados.** El User-Agent llevaba la version resuelta en
  runtime junto a un `cl` fijo, asi que cualquier version nueva producia un par que ningun cliente
  real emite: la 1.5.14 anunciaba el `cl` de la 1.5.8. Ahora ambos salen de una tabla unica, y una
  version desconocida se ignora a proposito —stale pero coherente— en vez de inventar la pareja.
  Verificado con una peticion viva contra `gemini-3.8-flash`.
- **`loadCodeAssist` mandaba dos cabeceras que el CLI no manda.** `X-Goog-Api-Client` con un
  `google-cloud-sdk vscode_*` y un `Client-Metadata` que declaraba MACOS desde Linux. Se quitaron.

### Changed

- **`anthropic-beta` usa el valor del CLI** (`thinking-binding-controls-2026-08-01`) en vez de
  `interleaved-thinking-2025-05-14`. **Sin verificar en vivo**: la cuenta disponible hoy no sirve la
  familia Claude, asi que el cambio queda ejercitado solo por pruebas unitarias. Se anota aqui para
  que nadie lo tome por medido.

## 2.9.11

### Fixed

- **Las cuentas revocadas o borradas reaparecian.** `saveAccounts` leia siempre del disco y fusionaba
  por `refreshToken`, asi que `invalid_grant`, `fresh start` y la re-autenticacion devolvian al
  archivo las cuentas que se acababan de quitar. Las tres rutas ahora reemplazan en vez de fusionar, y
  la re-autenticacion conserva `enabled`, `fingerprint`, `cachedQuota`, `modelCatalog` y
  `verificationRequired`.
- **Un JSON truncado borraba todas las cuentas.** `loadAccounts` devolvia `null` ante cualquier
  excepcion, no solo `ENOENT`, y el guardado lo interpretaba como "no habia archivo". Ahora distingue
  los dos casos y no escribe encima de un archivo ilegible.
- **El uso se acreditaba a la cuenta equivocada** cuando dos peticiones de la misma sesion corrian a
  la vez en v2: el adaptador recargaba el estado y solo persistia `activeIndex` y
  `cachedQuotaUpdatedAt`, y la entrada pendiente guardaba un escalar por sesion. Ahora se persisten
  `rateLimitResetTimes` y `modelCatalog`, y cada peticion lleva la cuenta que la atendio.
- **`keep_thinking` se perdia al reiniciar.** `SignatureCache` guardaba `thinkingText`, `textPreview`
  y `toolIds` en memoria pero al disco solo `{value, timestamp}`, y el temporal se creaba en otro
  filesystem, asi que la escritura dejaba de ser atomica.

Ocho pruebas nuevas, incluida una de dos peticiones concurrentes que deben acreditarse a cuentas
distintas. Suite: 1246 pruebas.

## 2.9.10

### Fixed

- **`claude-sonnet-4-6` ofrecia cuatro niveles de pensamiento inertes.** Es un modelo sin thinking en
  este backend (solo los ids con `thinking` reciben presupuesto) y el camino de request descarta
  cualquier `thinkingConfig` del cliente, asi que las cuatro variantes no hacian nada. Se quitaron en
  vez de dejarlas mintiendo; volver a ponerlas exige un id que piense de verdad.
- **Cualquier error que mencionara "model turn" abortaba la sesion.** La deteccion usaba un
  `includes("model turn")` suelto, asi que un timeout o un 429 con esa frase mataba la sesion y
  mostraba el aviso de recuperacion sin recuperar nada. Ahora solo matchea la redaccion real del
  backend.
- **`http.response` en v2 desencolaba la entrada de otra peticion.** El desencolado no filtraba por
  URL ni provider, asi que otra llamada HTTP de la misma sesion se llevaba el trabajo pendiente de
  Antigravity. Ahora se compara la URL normalizada en ambos lados.
- **`MAX_WARMUP_RETRIES` no limitaba nada** porque el contador solo devolvia 0 o 1; el tope nunca se
  alcanzaba.
- **Claves de cache de firmas** no cubrian `gemini-4` ni los niveles `-xhigh` / `-max`, y el borrado
  de `cachedContent` se llevaba por delante el legitimo.

Dieciseis pruebas nuevas. Suite: 49 archivos, 1238 pruebas.

## 2.9.9

### Fixed

- **Cuota semanal en cero oculta por la de cinco horas.** `fetchAccountQuotaDetails` guardaba solo
  la ventana corta, asi que una cuenta con `weekly` agotada y `fiveHour` con saldo se elegia en
  bucle: 429, marca en `rateLimitResetTimes`, y otra vez la misma cuenta en la peticion siguiente.
  Ahora se guarda el minimo de las dos ventanas y `ALLOWED_PREFIXES` cubre 3.8 Flash, Argon y
  Claude 5.5.
- **`All Antigravity accounts failed` con tres respuestas vacias seguidas.** El `continue` del
  bucle recorria los tres endpoints sin reintentar, y el contador global contaminaba la peticion
  siguiente de la sesion. Ahora reintenta el mismo endpoint, el contador vive por peticion y
  `EmptyResponseError` se propaga.
- **"Verify account" fallaba en cuentas sanas.** Apuntaba a PROD (429), con el User-Agent de
  Electron retirado y un modelo que ya no existe.
- **`google_search`** usa el endpoint con fallback, el User-Agent del CLI, respeta `thinking` y
  rota cuentas.
- **`usageMetadata` sintetico** salia envuelto en `{ response: ... }` y el SDK lo descartaba.

Once nuevas pruebas cubren cada caso, incluida la de una cuenta con `weekly` en cero que no debe
volver a ser elegida.

## 2.9.8

### Fixed

- **Hydrogen aparecia dos veces en el selector.** `familyIdOf` normalizaba los sufijos en orden
  fijo, asi que `gemini-4-hydrogen-tiered-high` perdia el nivel y conservaba `-tiered`, entraba como
  familia propia y se ofrecia como segunda fila. La normalizacion ahora itera hasta punto fijo y
  `isCoveredByCuratedCatalog` la reutiliza en vez de duplicarla.

### Added

- **`xhigh` como cuarta variante del selector**, arriba de `high`. OpenCode no puede expresarlo como
  `thinkingLevel`, asi que viaja como `thinkingConfig.thinkingBudget` (28672) y el resolutor lo
  devuelve al sufijo `-xhigh`, igual que hace el `max` de Claude. `#xhigh` ya no responde
  "Variant unavailable".

## 2.9.6

### Fixed

- **Los modelos Gemini llamaban a las herramientas sin argumentos.** OpenCode 2.3.2 envia las
  definiciones bajo `tools[0].functionDeclarations[].parametersJsonSchema`. El camino Claude ya
  leia ese campo; el camino Gemini lo ignoraba y reemplazaba el esquema por
  `{ type: "OBJECT", properties: {} }`, asi que el modelo veia herramientas sin parametros y
  llamaba a `read` sin `path`. Se extrae y normaliza en `normalizeGeminiTools` y
  `wrapToolsAsFunctionDeclarations`. Detalle en `docs/TOOL-ARGS.md`.

## [Unreleased]

### Fixed

- **The blocked-literal neutralization skipped bodies that arrive already
  wrapped.** `request.ts` splits on `isWrapped` and the neutralization lived
  inside the unwrapped branch, so a caller that already sent an
  Antigravity-shaped body (`{ project, request: { systemInstruction } }`) kept
  the literal and kept earning the 429. `neutralizeSystemInstructionInPayload`
  now walks both shapes before the split. Found by a review A/B between six
  models, not by a user report.

- **Antigravity answered 429 for every model while the quota report said 100%.**
  The block was content, not quota: the backend rejects a request whose
  `systemInstruction` contains the literal `tools.opencode.session_move`, which
  OpenCode injects in its Code Mode catalog and the plugin forwarded verbatim.
  Measured with one byte-identical body, interleaved, on both hosts: 200 x5
  benign, 429 x5 with the literal; case-insensitive, exact substring, only in
  `systemInstruction` (the same literal in `contents` passes), and only that
  name out of 19 `tools.opencode.*` tried. The plugin now inserts a space after
  the last dot, the only rewrite measured at 200 (backticks, `\.`, zero-width
  and the bracket form gave 429 or 400); it is still valid JavaScript member
  access.
- **The model catalog was read from a different host than the one serving
  requests.** `quota.ts` asked `cloudcode-pa.googleapis.com` while requests went
  to `daily-cloudcode-pa.googleapis.com`. Aligned, the account went from 7 to 10
  visible models: Gemini 4 Hydrogen, its sonar and tiered variants, and Gemini 4
  Neon appeared without any discovery change.
- **A 60-second speed guard switched off accounts that still had quota.** A short
  reset window blocked unconditionally, and the adapter marked the family-wide
  quota key (no model), so one 429 on one model took the whole provider down and
  the reason fell through to `temporarily unavailable`. The guard now consults
  the real quota, the adapter marks the model key, and the reason names its
  cause.
- **The tier suffix is mandatory in the backend model id.** `gemini-4-hydrogen`
  answers 404; `gemini-4-hydrogen-medium` answers 200. Documented with the rest
  of the `agy` 1.5.11 contract in `docs/AGY-CONTRACT.md`.

### Added

- **Gemini 4 Hydrogen's `xhigh` tier is recognized.** The official CLI 1.5.9
  lists Hydrogen as Low|Medium|High|XHigh and already accepts `--effort xhigh`,
  but `TIER_SUFFIX` and `TIER_ORDER` only knew low|medium|high|max, so
  `gemini-4-hydrogen-xhigh` was not grouped with its family. The tier is now
  parsed and stripped from the family id. It is deliberately not offered as a
  picker variant: OpenCode's `ModelThinkingLevel` has no `xhigh`, and faking one
  would silently downgrade the request. The `-xhigh` suffix still travels through
  the launch-model path.

### Fixed

- **A quota window with a future reset was treated as exhausted.** The cached-quota
  check only looked at `resetTime`, so any group whose reset had not happened yet
  counted as drained. Weekly-only buckets (Gemini 4 Argon) always carry a future
  reset, which kept the model blocked for the whole window while reporting
  `quota exhausted (100% remaining, resets at ~07:24, in 168.0h)`. The group now
  counts as drained only when `remainingFraction` is at or below
  `QUOTA_EXHAUSTED_EPSILON` (0.01), and a missing fraction fails open: an
  unmeasured window is unknown, not empty. The same criterion drives the wait-time
  calculation so the message and the decision cannot disagree.

## [2.9.1] - 2026-11-13

### Fixed

- **The CLI version fallback was two releases behind.** `ANTIGRAVITY_CLI_VERSION_FALLBACK`
  still said `1.5.3` while the CLI auto-updater reports `1.5.8` at 100% rollout. At runtime
  `initAntigravityCliVersion()` already fetches the live value, so signatures were correct;
  the stale constant only mattered when the updater was unreachable, which is exactly the
  case a fallback exists for.

## [Unreleased]

### Docs

- **Gemini 4 Carbon is covered by discovery, and not yet observed.** The `gemini-4-*`
  allowlist already matches `gemini-4-carbon` and its thinking variants, so no release is
  needed when an account is granted it. It has not been validated against a live catalog:
  the reference account does not receive the model yet, and a full refresh still answers
  with the seven documented models.

## [2.9.0] - 2026-11-09

### Changed

- **A new model family no longer needs a release.** Discovery recognised tiered families from a list (`gemini-4-argon`, `claude-sonnet/opus-5-5`) and a fixed tier vocabulary (`low|medium|high|max`). Both are learned from the catalog now: ids that share a base and differ by a thinking suffix group into one family with its variants, and the request path builds `family-<tier>` from what discovery recorded instead of matching a name list. A family that debuts `minimal` — Gemini 4 Hyperion advertises `hyperion-minimal|low|medium|high` — or a name nobody has seen works the day the account lists it.
- **Forward-only stays enforced, generically.** A versioned line still has to be newer than the curated floor, and an unknown suffix is only trusted when the catalog also lists the plain base: without that, `gemini-2.5-flash` and `gemini-2.5-pro` would group as one model with `flash` and `pro` variants.
- `docs/MODEL-VARIANTS.md` and both READMEs describe the rule instead of listing the families it covers.

## [2.8.4] - 2026-11-09

### Fixed

- **`install.sh` cleans up after previous installs.** It now drops configured paths that no longer exist and duplicated entries, not only the ones named after this plugin. A dead path stays silent at load time and misleads anyone debugging why a plugin "does not work".

## [2.8.3] - 2026-11-09

### Fixed

- **The release tarball could not load.** OpenCode resolves a configured plugin directory by the conventional name at its root (`index.js`), not by `main`, and the packed plugin had neither that file nor its dependencies — an unpacked install left a directory OpenCode could not import, so the provider never registered and every request fell through to "API key not valid". The pack now builds one self-contained `dist/standalone.js` and a root `index.js` that re-exports it: no `node_modules`, no build step, 725 KB instead of 12 MB. Verified by unpacking the tarball, pointing `plugins` at it, restarting the service and running a prompt — the answer comes back.
- **`install.sh` says to restart the service.** A server already running keeps the old module in memory, so a path change only takes effect after `opencode service restart`; without it the install looks broken.

## [2.8.2] - 2026-11-09

### Changed

- **Model reference rewritten against a live account.** The table now lists all seven models the plugin registers — Gemini 3.8 Flash, Claude Sonnet 4.6, Claude Opus 4.6 Thinking, GPT-OSS 120B, Gemini 4 Argon, Claude Sonnet 5.5 and Claude Opus 5.5 — with the variants each one actually accepts (Argon: `low|medium|high`; Claude 5.5: `low|medium|high|max`). Claude 4.6 is marked as retiring rather than with a date that has passed, and the discovery paragraph no longer repeats the list.
- **Quota warning for the fast-burning models.** Gemini 4 Argon and both Claude 5.5 models consume quota several times faster than the rest; the README now says so up front instead of leaving it to be discovered.

## [2.8.1] - 2026-11-09

### Added

- **`install.sh`**: downloads a release tarball, unpacks it under `~/.local/share/opencode-antigravity-auth/` and wires the config entry. `curl` and `tar` are the only requirements — no npm, no git, no build step. Takes an optional version (`install.sh v2.8.1`), respects `OPENCODE_ANTIGRAVITY_HOME` and `XDG_CONFIG_HOME`, keeps the other keys of `opencode.json` intact, and writes to whichever key the config already uses (`plugin` on v1, `plugins` on v2).

### Fixed

- **The documented install path did not work.** `"plugins": ["github:JoshRob297/opencode-antigravity-auth"]` fails with `git dep preparation failed` in OpenCode's embedded npm, on 1.19.5 and 2.2.6, from a clean machine, and **against the upstream repository too**. `README`, `README.es.md` and `docs/TROUBLESHOOTING.md` now lead with the tarball and the installer, and say plainly that the `github:` spec is broken instead of claiming it clones and builds. Real npm still installs the same spec, which is why Option C stays available.
- **2.8.0's changelog was wrong about this**: it stated the `github:` spec "still clones and builds the plugin on install". It does not, on the OpenCode builds tested.

## [2.8.0] - 2026-11-08

### Changed

- **`dist/` is no longer tracked in git.** The compiled output of `src/` was committed, and CI failed any pull request whose committed `dist/` differed from a fresh build. That forced every source change to carry generated files and made reviews noisy without protecting anyone: the build is reproducible from the sources. `dist/` is now in `.gitignore`, and CI builds it but no longer compares it against the index. `npm run build` still produces it locally.
- **Installs are unchanged for users.** The build happens where the package is consumed, via the existing `prepare` script (`npm run build`):
  - the `github:JoshRob297/opencode-antigravity-auth` (or pinned `#vX.Y.Z`) spec in `~/.config/opencode/opencode.json` still clones and builds the plugin on install;
  - the `.tgz` attached to each release is packed after `npm run build` in the release workflow, so it already contains `dist/`;
  - `npm install github:JoshRob297/opencode-antigravity-auth` builds `dist/` through `prepare` as part of the npm install.
  Sources checkouts follow the same path: `npm install` runs `prepare`, and `npm run build` rebuilds on demand. No manual step was added.

## [2.7.0] - 2026-11-08

### Added

- **A request that times out waiting for the first response header is retried instead of failing.** A deep-reasoning model can take more than a minute before the backend emits its first header, and Node's HTTP/2 client gives up with `http2: timeout awaiting response headers` while the model was still about to answer. The Antigravity CLI 1.5.3 retries in that case, and now the plugin does too: three attempts, one second apart and doubling. Only that failure is retried, and only when no response object exists — a partially read body is never replayed. Everything else keeps its existing path: `ECONNRESET`, a refused connection, a `429` and every accounted error.

## [2.6.1] - 2026-11-08

### Fixed

- **The offline fallbacks were behind the clients they stand in for.** `ANTIGRAVITY_CLI_VERSION_FALLBACK` was `1.5.1` while the CLI auto-updater has been serving `1.5.3` as stable to 100%, and `ANTIGRAVITY_VERSION_FALLBACK` was `1.18.3` against a fixed IDE baseline of `2.0.6`. Online runs were never affected — `initAntigravityCliVersion()` and `initAntigravityVersion()` resolve the live value at startup — but an install that could not reach the updater within the 5 s timeout sent a signature two CLI versions old. Found by the canary drift check (issue #86).

### Docs

- **The API spec now records two measurements from `agy` 1.5.3** that would otherwise be "fixed" into a regression: the changelist inside the signature does not need to match the CLI build, and deep-reasoning models can exceed a minute before the first response header, so a fetch layer must not abort earlier.

## [2.6.0] - 2026-11-08

### Changed

- **The project has a name: Antigravity Auth — Reloaded.** The repository URL is unchanged, so every existing install (`github:JoshRob297/opencode-antigravity-auth`) keeps working exactly as before; only the title, the description and the release titles change. The upstream this continues has not been committed to since 2026-10-27, and its community pull requests and issues are unreviewed.

### Added

- **Every release ships the packed plugin as an asset.** `npm pack` runs in the release workflow and the resulting `.tgz` is attached to the release, so a version can be installed without cloning or building, and the download counter on the releases page becomes a real adoption signal. The README now shows both installs: the auto-updating repository spec and a spec pinned to a tag.
- **A canary workflow** runs the build and the full test suite daily on a clean runner, so dependency rot or a Node change is caught before a user reports it. The credentialed end-to-end run against the live Antigravity service needs an account and is not in CI.
- **`docs/UPSTREAM-PRS.md`** records, for every open pull request on the upstream project, whether its problem exists here. Three of the five fix code that no longer exists in this line; one contradicts a measured design decision; one (moving state out of the watched config directory) is real and is tracked for its own release.

### Notes

- No source changes in this release: the code is the same as 2.5.4, which passes 1,162 tests, typecheck and build.

## [2.5.4] - 2026-11-07

### Fixed

- **Thinking variants were ignored: every request went out as the lowest tier.** In OpenCode v2 the model transform registers variants as `Model.Variant.settings`, but those settings are never forwarded to an OAuth/http-hook provider. Measured on 2.5.3: `google/antigravity-gemini-3.8-flash#high`, `#medium`, `google/antigravity-gemini-4-argon#high` and `google/antigravity-claude-opus-5-5#high` all reached the backend as their `-low` tier, and the final body carried no `generationConfig.thinkingConfig` at all. The model answered, so the degradation was silent. The plugin now bridges the variant from the session `context` hook (which still exposes `model.variant`) into `options.thinkingConfig`: `thinkingLevel` for Gemini 3.8 Flash and the tiered families (Argon, Claude 5.5), `thinkingBudget` for Claude ids that carry thinking. Verified end to end: the ledger records `gemini-3.8-flash-high`, `gemini-4-argon-high` and `claude-opus-5-5-high` when those variants are selected.

### Docs

- **Model variants page** explains the v2 bridge and why the variant has to travel through `context` instead of the model registration.

## [2.5.3] - 2026-11-07

### Fixed

- **Claude (and every non-Gemini-3.x model) answered with "This version of Antigravity is no longer supported" instead of content.** The plugin only used the official CLI signature for Gemini 3.7/3.8 Flash, Gemini 4 and Argon; everything else kept the generic Electron UA, which the backend stopped accepting. It now returns `HTTP 200` with a refusal message, so the turn looked successful. Every content request carries the CLI User-Agent. Measured on a three-account pool for `claude-sonnet-4-6`, `claude-sonnet-5-5`, `gemini-3.8-flash` and `gemini-4-argon-*`: generic UA returns the refusal text, CLI UA returns content.
- **Dead fingerprint headers removed** from the request path: the UA was the only consumer, and it is now a constant.

### Docs

- **API spec updated:** the Electron UA is gone for every model, and the failure mode is a `200` with text rather than a `404`, so it cannot be detected from the status code.

## [2.5.2] - 2026-11-05

### Changed

- **CLI signature fallback bumped to 1.5.1** (`agy update`: 1.4.12 -> 1.5.1, stable, 100% rollout). The signature is resolved from the CLI auto-updater at startup, so the runtime already used 1.5.1; this only keeps the offline fallback in step. Verified with a live request on `gemini-3.8-flash`: `agy models` still lists the same catalog and the request succeeds with the new signature.
- **Docs: remote-agent sessions are not measured.** `agy --remote-agent` runs the loop on Google's side and rejects `--print` today, so the plugin cannot see those requests. A zero in the ledger means "not measured here", not "nothing consumed".

## [2.5.1] - 2026-10-31

### Fixed

- **Argon soft-quota checks read the Gemini Pro bucket.** `resolveQuotaGroup` mapped every non-flash Gemini id to `gemini-pro`, so a soft-quota check for `gemini-4-argon-*` consulted the Pro number: an exhausted Argon bucket blocked Argon requests for the wrong reason, and a real Pro exhaustion could hide behind Argon. Argon now resolves to its own group, and the three cached-quota builders store it separately instead of folding it into Pro/Flash.

## [2.5.0] - 2026-10-31

### Added

- **Per-request token ledger.** Every streaming response appends one JSONL row with the account, model, variant and the backend `usageMetadata` counts (input, output, reasoning, cache read). `antigravity-usage.jsonl` lives next to the other plugin state and is append-only.
- **Measured bucket capacity.** Each quota check records its percentages; pairing them with the ledger yields `TOKENS/1%`, `CALLS/1%` and the share of windows where the bucket actually moved. Measured on Argon: two 32k-token calls dropped the bucket 1.01 points, two 15k-token calls dropped it 0.00 points, so the report publishes both readings and labels the linear estimate as informational instead of asserting an allowance Google never publishes.
- **`antigravity_usage` tool and `/antigravity-usage` command.** Consumption per account, per model and per day, plus the capacity table.

## [2.4.3] - 2026-10-31

### Fixed

- **`antigravity_stats` and `/antigravity-stats` reported "Sin actividad registrada aun" forever.** The v2 path never wrote to `EngineStatsManager`: it updated the account manager only, so the report was empty no matter how much traffic went through. Responses are now counted where they happen (success on the serving account, `429`/`403` as a rate limit, other failures as errors; a `404` entitlement miss is not charged as an error).
- **Counters were lost by the 1.5 s save debounce.** A one-shot `opencode run` exits before the timer fires, so those sessions left no trace. Writes are immediate.
- **A long-lived server showed its startup snapshot.** The report reloads `antigravity-stats.json` when another process has written it, and keeps unsaved increments when it is the writer.

### Docs

- **Engine statistics documented** (EN/ES): what is counted, why a `404` is not an error, and what the file contains.

## [2.4.2] - 2026-10-31

### Fixed

- **`debug: true` writes the outbound request again on the v2 path.** The v2 adapter never logged the request it sent, so the debug log stayed empty and the only way to see the final body was patching the plugin. Every request now overwrites `antigravity-logs/last-request.json` with the URL, the model id, the header names (values are never written) and the full body, which is exactly what `antigravity-preflight --capture` reads.

### Docs

- **How to audit what reaches the model.** Documents the audit dump and the preflight command, including why the harness-injected `AGENTS.md` can block a stricter model even when the user prompt is harmless.

## [2.4.1] - 2026-10-31

### Fixed

- **The safety block message no longer blames the wrong filter.** A `finishReason: SAFETY` with empty content is now worded per family: Claude says the block comes from the provider's monitor on the account and that `safety_level` does not apply, while Gemini keeps the rephrase message. Measured 2026-10-31, the classifier reacts to a handful of words in the system prompt: `frida-server` or "exploit generation" blocked `claude-sonnet-5-5` and `claude-opus-5-5`, while `claude-sonnet-4-6` and Gemini answered the same request.

### Docs

- **`safety_level` scope documented.** It is a Gemini control and is never sent on Claude requests; documents the per-account Claude monitor, the measured trigger matrix, and the four steps to diagnose a block in README and TROUBLESHOOTING, both languages.

## [2.4.0] - 2026-10-31

### Added

- **Entitlement-aware rotation.** Each account's usable model catalog is now measured from `fetchAvailableModels` and persisted (`modelCatalog` in `antigravity-accounts.json`); account selection skips any account that provably lacks the requested model. A pool that mixes Free/AI Plus accounts with one that holds the Gemini 4 "Argon" grant now routes Argon requests to the entitled account and still uses every account for `gemini-3.8-flash`, instead of handing Argon to a Free account that answers `404 NOT_FOUND`.
- **Bounded 404 failover.** A `404 NOT_FOUND` on a model another account in the pool serves rotates to the next account (one attempt per account, then it stops) and invalidates that account's cached catalog. It no longer surfaces the misleading "request preview access" message for a pool that already has access. `404` never puts an account on quota cooldown.
- **Pool-wide discovery.** `model_discovery` now unions the catalogs of every enabled account instead of asking the active one only, so Argon/Claude 5.5 stay selectable when the active account is not the entitled one.
- **Thinking tiers grouped into variants.** The backend exposes one id per tier (`gemini-4-argon-low|medium|high`, `claude-sonnet-5-5-*`); discovery registers a single selector entry (`antigravity-gemini-4-argon`, `antigravity-claude-sonnet-5-5`, `antigravity-claude-opus-5-5`) with `low|medium|high` variants and resolves the variant to the id suffix. Limits come from the backend when declared (Claude 5.5: 1M context / 128k output).

### Fixed

- **`-disabled` placeholder no longer surfaced.** Non-entitled accounts receive `gemini-4-argon-disabled` (no `quotaInfo` block). It was being registered as a selectable model that always answered `404`; it is now denylisted and excluded from the catalog.
- **Empty `SAFETY` payload explained.** A `finishReason: SAFETY` with an empty text part (measured on Claude 5.5 with a long agent prompt) now carries an explicit "blocked by the model's filters" message instead of surfacing as an opaque provider error, while keeping any `thoughtSignature` part intact.
- **Clear message when nobody can serve a model.** When every measured account lacks the model, the plugin says so instead of reporting an exhausted quota.
- **CLI signature fallback bumped to 1.4.12** (upstream stable, 100% rollout).

### Docs

- **Full pass over README and every guide (EN/ES), removing what no longer holds.** Dropped the v2.0.0 narrative (stale test counts, the old `HEALTH` column, the 3.6/3.7/3.1-Pro claims) in favour of a current-state summary; replaced the "Argon needs a paid plan" and "plan matrix" statements with the measured per-account grant; documented the separate Argon bucket, the Claude 4.6 retirement, the entitlement-aware rotation in every strategy, the grouped tier variants and the new quota report. `docs/ANTIGRAVITY_API_SPEC.md` gained the `fetchAvailableModels`/`retrieveUserQuotaSummary` actions and a measured quota-bucket table.

### Changed

- **Quota report rebuilt around the per-account shape the backend returns now.** `antigravity_quota` and `/antigravity-quota` render one table per model family, with `Gemini 4 Argon` kept separate from `Gemini Models` instead of being folded into it by a substring match; only the windows a family actually has (Argon is weekly-only); the short reset countdown per window, and a **`USABLE`** column that turns to `no` (with the countdown to its reset) while any window of that family is at `0%` - a 5h bar with quota left is meaningless once the weekly bucket is empty, which is exactly what a static `HEALTH 100%` used to hide; and a measured **account capabilities** table (models reachable, Argon remaining and reset, Claude 4.6 and 5.5 reported separately, 3.8 Flash) - Claude quota is shared by the family, so a Free account can show Claude quota and still lack 5.5. Accounts that were never measured say `not measured` instead of guessing.

## [2.3.0] - 2026-10-27

### Added

- **Historical Tool Response Pruning (`pruneHistoricalToolResponses`):** Automatically trims oversized tool outputs (>30,000 characters) in historical conversation turns (turns older than the last 2). Prevents massive prompt bloating from giant log dumps or large file reads that cause Google Cloud Gateways to terminate TCP sockets (`ECONNRESET`) after 60 seconds of silent pre-computation.
- **Transport Failure Circuit Breaker in v2 Adapter:** Implements a sliding failure counter for socket dropouts (`ECONNRESET`, stream truncation, EOF). After 3 consecutive transport failures on the same session, the circuit breaker halts the retry loop with `{ retry: false }`, preventing runaway 11-attempt retry loops and alerting the runner to compact context.

## [2.2.1] - 2026-10-27

### Fixed

- **Transport error failover for ECONNRESET in OpenCode v2 adapter:** The `retry` hook now marks socket connection closures (`ECONNRESET` / `socket connection was closed unexpectedly`) as rotatable events, immediately advancing to the next healthy account instead of endlessly retrying on the failing account.
- **Soft Quota default threshold set to 100:** Disables artificial "quota exhausted" / "temporarily unavailable" blocking when weekly/5h quotas are heavily utilized, allowing full consumption of remaining quota across accounts.
- **Antigravity CLI fallback version updated to 1.4.8:** Synchronized hardcoded fallback with Google's latest stable 100% rollout of the Antigravity CLI auto-updater.

## [2.2.0] - 2026-10-24

### Added

- **Full Gemini 4 ("Argon") routing compatibility:** Requests invoking `gemini-4` and `argon` now automatically present the official Antigravity CLI client signature (`antigravity/cli/... (aidev_client; ...)`), eliminating false `404 NOT_FOUND` responses for accounts entitled to Argon.
- **Model Discovery support for Argon:** Accounts with active Google AI Pro (paid), Ultra, or Enterprise tiers automatically discover and register `antigravity-gemini-4-argon` (with `low`, `medium`, `high` thinking tiers) via `model_discovery: true`.

### Changed

- **CLI signature fallback updated to 1.4.7:** Synchronized with the latest upstream Antigravity CLI release.
- **Official CLI headers for Quota Summary:** `retrieveUserQuotaSummary` and `fetchAvailableModels` now send CLI headers to preserve both `Gemini Models` and `Claude and GPT models` dual-window groups.
- **Documentation:** Updated `README.md` and `README.es.md` highlighting Argon availability for entitled accounts, with explicit usage recommendations regarding accelerated quota consumption.

## [2.1.0] - 2026-10-19

### Added

- **Hide foreign Google models (`hide_foreign_models`):** Opt-in setting to suppress models.dev built-in Google models from polluting the picker when using Antigravity OAuth credentials.

## [2.0.5] - 2026-10-14

### Fixed

- **Thinking variant (effort) ignored on wrapped requests (closes #37).** In `prepareAntigravityRequest`, the backend model (`gemini-3.8-flash-{low|medium|high}`) was resolved from the *name-derived* tier **before** the variant/effort (`providerOptions.google.thinkingLevel` / `generationConfig.thinkingConfig.thinkingLevel`) was applied, so wrapped requests (what OpenCode sends) always fell back to `-low` regardless of the selected effort. The variant is now extracted and applied before any backend-model resolution, covering both wrapped and unwrapped bodies.

| Case | Before | After |
|---|---|---|
| wrapped + effort high (providerOptions) | `gemini-3.8-flash-low` | `gemini-3.8-flash-high` |
| wrapped + effort high (generationConfig) | `gemini-3.8-flash-low` | `gemini-3.8-flash-high` |
| unwrapped + effort high | `gemini-3.8-flash-high` | `gemini-3.8-flash-high` |

- Added 2 regression tests. Full suite: 39/39 files, 1059 passed.
- Credit: approach inspired by community PR #38; landed as a minimal change that keeps the variants design.

## [2.0.4] - 2026-10-13

### Removed

- **Pruned dead Gemini models from the consumer catalog.** Following the 2026-10-13 plan change, `antigravity-gemini-3.7-flash`, `antigravity-gemini-3.6-flash` and `antigravity-gemini-3.1-pro` are **Google AI Ultra / Enterprise-only** and are no longer registered by the plugin (selecting them would fail with `404`). `OPENCODE_MODEL_DEFINITIONS` and `OPENCODE_WHITELIST_MODELS` now only expose models actually available on consumer plans.

### Changed

- Registered models are now: `antigravity-gemini-3.8-flash` (default), `antigravity-claude-sonnet-4-6`, `antigravity-claude-opus-4-6-thinking`, `antigravity-gpt-oss-120b-medium`.
- Backend model resolvers for 3.7/3.6/3.1 Pro are retained (harmless) for future/Enterprise use, but no longer surfaced as selectable models.
- Docs (`README.md`, `docs/MODEL-VARIANTS.md`): removed dead model entries; noted that Gemini 3.8 Flash is the only consumer Gemini model.
- Updated `config/updater` tests and the `/antigravity-setup` report to the trimmed catalog.

## [2.0.3] - 2026-10-13

### Changed (docs + deps)

- **Maintenance paused pending a competitive Google model.** After extended real-world use, new plugin work is on hold until Google ships a model genuinely worth paying for:
  - **Gemini 3.8 Flash** is very fast at code generation but still produces failures and does not reach parity with models such as DeepSeek, let alone frontier models.
  - **2026-10-13:** Google released **Gemini 4 ("Argon")** but restricted it to **Google AI Ultra / Enterprise** (not Google AI Pro). The same day, **Gemini 3.7 Flash, Gemini 3.6 Flash and Gemini 3.1 Pro moved to Enterprise-only**, leaving consumer plans with **Gemini 3.8 Flash** as the only Gemini model. **Gemini 3.5 Pro** has still not shipped.
  - The Antigravity backend remains unreliable for paid plans (tier recognized but not applied; `paidTier` even dropped to free on some accounts), Claude 5.5 is unavailable, and Claude 4.6 + GPT-OSS-120b are scheduled for removal on **2026-11-02**.
- No functional changes. The plugin stays usable as-is; pin a known-good release.

### Dependencies

- Bump `@opencode-ai/plugin` from `1.18.33` to `1.18.35` (#36).
- Bump `@types/node` from `26.6.3` to `26.6.4` (#35).
- Bump the vitest group (`vitest`, `@vitest/coverage-v8`, `@vitest/ui`) from `5.0.2` to `5.0.3` (#34).

### Fixed

- README: removed a dead link to an internal entitlement report that is no longer published in this repository.

## [2.0.2] - 2026-10-07

### Fixed

- **OpenCode v2 OAuth Integration Registration (Closes #30):** `setupV2` in `src/v2/adapter.ts` now calls `context.integration.transform` to register the `google` Antigravity OAuth method (`id: antigravity-oauth`, `type: oauth`, `authorize`/`refresh`/`label`). Previously the v2 path only registered session/model/tool/command transforms, so `opencode auth login` (and the TUI connect flow) only offered the core API-key method and never the Google OAuth option. Implements the native V2 `IntegrationOAuthMethodRegistration` contract (`authorize` returns `mode: "code"` with the Google consent URL; the code callback exchanges PKCE and returns a `Credential.OAuth`).
- **Multi-Account Pool Wiring in v2:** Every successful v2 OAuth authorization is now persisted through `persistAccountPool` (exported from `src/plugin.ts`) so new accounts are appended/deduplicated into `antigravity-accounts.json` and picked up by the rotation engine. The connection label shows the Google account email.
- **v2 Model Catalog Registration Correctness:** Removed the non-existent `ModelEditor.add` branch. Models are now registered through the real `editor.update("google", modelID, draft => ...)` path (which seeds `Model.Info.default` and adds the model under an available provider). Drafts now set `enabled`, `capabilities` (from modalities) and map variants to the real `Model.Variant` shape (`{ id, settings }`) instead of the previous invalid `{ id, ...thinkingLevel }` object.
- **v2 Tool Registration Shape:** `ToolEditor.add` no longer receives a bogus `id` field; the effective tool id is derived from `name` as OpenCode v2 expects.
- **v2 Slash Commands Now Deliver Output:** `CommandDefinition.execute` receives `{ sessionID, prompt, delivery }` and must deliver its own output - returning a string was silently ignored. `/antigravity-quota`, `/antigravity-stats` and `/antigravity-setup` now admit a synthetic session message with the report (no model turn triggered).
- **Accurate v2 Type Contracts:** Replaced the hand-rolled `V2Context` with typed local contracts that mirror `@opencode/plugin@2.0.24` (`IntegrationEditor`/`IntegrationMethodRegistration`, `ModelEditor`, `ToolEditor`, `CommandEditor`, `SessionDomain`) without adding a runtime dependency.

### Added

- **Regression Test for v2 OAuth Integration:** `src/v2/adapter.test.ts` now asserts the `google` OAuth method (`antigravity-oauth`) is registered during `setupV2`.

## [2.0.1] - 2026-10-03

### Fixed

- **OpenCode v2 Native Plural Keys (`plugins` & `providers`):** Upgraded `updater.ts` and auto-update `checker.ts` to detect, preserve, and default to OpenCode v2 plural keys without injecting conflicting singular keys (`plugin`/`provider`), eliminating configuration normalization errors (`path=$.providers.google kind=invalid action="skipped malformed recognized value"`).
- **Streaming Guardrail Interceptor (MALFORMED_FUNCTION_CALL):** Intercepted Google Cloud Code `finishReason: "MALFORMED_FUNCTION_CALL"` when Gemini 3.8 Flash outputs empty tool calls, converting to clean `STOP` with sanitized messaging and adding consecutive streak bounding (3 attempts) to prevent runner loop freezes.
- **V2 Session Concurrency & FIFO Queue:** Decoupled `pendingRequests` and `pendingFamily` in `src/v2/adapter.ts` into a bounded per-session FIFO queue (`pendingBySession`), preventing request/metadata collisions when subagents or parallel tool calls execute simultaneously in the same session.
- **Access Token Caching in V2 Adapter:** Replaced redundant Google OAuth round-trips with shared in-memory token cache (`getAccessToken` via `resolveCachedAuth`), eliminating unnecessary token refreshes on every model call.
- **Build Artifacts & Distribution Packaging (Closes #26):** Tracked `dist/src/plugin/stats.*` and `dist/src/v2/adapter.*` in git, unignored `dist` in `.gitignore`, and added CI sync guard ensuring committed `dist/` matches `src/`.
- **Clean UI Compliance:** Purged residual emojis from error/status logs across the plugin core, CLI scripts, documentation, and GitHub templates.
- **Dependency Security:** Bumped transitive `hono` (via `@openauthjs/openauth`) to a patched release, clearing all `npm audit` advisories.

### Changed

- **Default `auto_resume`:** Aligned `DEFAULT_CONFIG.auto_resume` to `false` matching Zod schema specifications to prevent unintended prompt dispatches upon session error recovery.

## [2.0.0] - 2026-09-22

### Added

- **OpenCode v2 Native Engine & Full Specification Support** - Major release elevating the plugin to full OpenCode v2 standards with hybrid backward compatibility:
  - **Dynamic Model & Variant Registration:** Registers all Antigravity models (`gemini-3.8-flash`, `gemini-3.7-flash`, `gemini-3.6-flash`, `gemini-3.1-pro`, `claude-sonnet-4-6`, `claude-opus-4-6-thinking`, `gpt-oss-120b-medium`) with `active` status and complete variants (`low`, `medium`, `high`, `max`), eliminating `VariantUnavailableError`.
  - **New Real-Time Stats Command & Tool (`/antigravity-stats` & `antigravity_stats`):** Instant local diagnostic dashboard reporting per-account request distribution (OK / 429 / Errors), live health score, active rotation state, and thinking signature cache hit rate (without external network latency).
  - **Health Metrics in `/antigravity-quota`:** Integrated compact `HEALTH` column into the 5h and weekly quota tables.
  - **Persistent Engine Stats (`antigravity-stats.json`):** Retains health scores and usage counters across daemon/service restarts in `~/.config/opencode/antigravity-stats.json` (auto-gitignored).

### Fixed

- **OpenCode v2 Model Selector Deprecation:** Cleansed catalog by ensuring unauthenticated native built-in Google Studio/Vertex models are suppressed from selection, presenting only authenticated Antigravity models.
- **Plugin Directory Packaging:** Updated plugin structure to satisfy v2 directory requirements.

## [1.19.0] - 2026-09-20

### Added

- **Model Addition: `antigravity-gpt-oss-120b-medium`** - Integrated Antigravity's native 120B open-source model into `OPENCODE_MODEL_DEFINITIONS` with 131k context window and full multi-account routing support.
- **Official Antigravity CLI v1.2.7 Signature Parity** - Synchronized client signature headers and User-Agent to `antigravity/cli/1.2.7 (aidev_client; os_type=linux; arch=amd64; cl=962369648; auth_method=consumer)`, matching the latest Google Antigravity binary release.

### Fixed

- **Strict Tool Schema Sanitization (Fix HTTP 400 `property is not defined`)** - Cloud Code API backed by Protobuf rejects tool calls when schema `required` arrays contain properties not declared in `properties`. Fixed `toGeminiSchema` to purge orphan required elements, omit empty required arrays, and enforce full schema sanitization on pre-wrapped `functionDeclarations` tools.

## [1.18.0] - 2026-09-14

### Added

- **OPSEC Safety Shield & Telemetry (`safety_shield`)** - Real-time interceptor and mitigation engine for Google Gemini `safetyRatings`:
  - **Live Extraction:** Stream transformer captures per-chunk `safetyRatings` probabilities (`NEGLIGIBLE`, `LOW`, `MEDIUM`, `HIGH`) across all harm categories.
  - **OPSEC Logging & UI Toasts:** Flags suspicious queries (`HIGH` risk or `MEDIUM` jailbreak) directly in logs and displays clean notifications in OpenCode TUI.
  - **Preventive Multi-Account Rotation (Account Shield):** Automatically tracks consecutive high-risk responses per account (`consecutiveHighRiskTriggers`). When reaching the configured threshold (default `2`), the plugin immediately rotates to the next available Google account (`advanceToNextAccount`), preventing abuse flag accumulation on individual personal accounts.

## [1.17.1] - 2026-09-12

### Fixed

- **Strip `x-goog-api-key` Header (Fix 400 `API_KEY_INVALID`)** - OpenCode injects an invalid AI Studio / Vertex API key via the `x-goog-api-key` header when intercepting requests to `generativelanguage.googleapis.com`. The Antigravity backend (`cloudcode-pa.googleapis.com`) prioritized this header over `Authorization: Bearer`, rejecting requests with `400 INVALID_ARGUMENT` (`API_KEY_INVALID: "API key not valid. Please pass a valid API key."`). Stripped `x-goog-api-key` alongside `x-api-key` in `prepareAntigravityRequest`.

## [1.17.0] - 2026-09-12

### Removed

- **Legacy `gemini-cli` Fallback Mode Removed (Permanent Fix for 403 `#3501`)** - Completely removed legacy VS Code / `gemini-cli` headers, endpoints, and `-preview` model mutators. Google recently restricted the VS Code backend (`cloudcode-pa.googleapis.com` with `ideType=VSCODE`) strictly to paid Enterprise licenses, causing all fallback requests to fail with HTTP 403 `#3501` (`SUBSCRIPTION_REQUIRED`). All requests now route exclusively through official Antigravity signatures (`aidev_client`), ensuring 100% reliable 200 OK responses.

## [1.16.0] - 2026-09-12

### Added

- **Configurable Safety Filtering (`safety_level`) with Google Native Default** - Replaced mandatory permissive injection with a user-configurable `safety_level` parameter (`"medium"` | `"high"` | `"none"`):
  - `"medium"` (Default): Mirrors Google native baseline (`BLOCK_MEDIUM_AND_ABOVE`), ensuring standard telemetry and maximum account security.
  - `"high"`: Moderately permissive (`BLOCK_ONLY_HIGH`), reducing false positives for programming and debugging.
  - `"none"`: Fully permissive (`BLOCK_NONE` + `HARM_CATEGORY_JAILBREAK`). Emits explicit console disclaimer that usage is strictly at the user's discretion and responsibility.

## [1.15.0] - 2026-09-12

### Fixed

- **Decommissioned Autopush Endpoint Removed (Fix 403 `#3501`)** - Google recently restricted the `autopush-cloudcode-pa.sandbox.googleapis.com` endpoint to internal enterprise accounts, causing consumer and Gemini AI Pro accounts to fail with HTTP 403 `#3501` (`SUBSCRIPTION_REQUIRED`). Removed `autopush` from `ANTIGRAVITY_ENDPOINT_FALLBACKS` and `ANTIGRAVITY_LOAD_ENDPOINTS`, routing requests strictly through active `daily` and `prod` endpoints.
- **Model Resolution Precedence** - Fixed priority checks in request preparation to ensure `gemini-3.8-flash` resolution never cascades into legacy resolvers.

## [1.14.0] - 2026-09-12

### Removed

- **Deprecated Gemini 3.5 Flash** - Completely removed `antigravity-gemini-3.5-flash` from model definitions and whitelists, aligning with Google Antigravity backend deprecation.

### Added

- **Automatic Google Model Whitelist Injection** - `updater.ts` now automatically injects a strict `provider.google.whitelist` into `opencode.json` on initialization. This hides 18+ unauthenticated built-in Google models (Gemini Studio/Vertex) on clean installs, showing only usable Antigravity models.
- **In-Flight 403 `#3501` (`SUBSCRIPTION_REQUIRED`) Auto-Recovery** - Intercepts HTTP 403 `#3501` responses, invalidates stale project contexts, triggers immediate auto-onboarding (`onboardManagedProject`), and persists the assigned project without interrupting the user's session.
- **Auto-Update Slash Command (`/antigravity-update`)** - Automatically provisions `/antigravity-update` into `~/.config/opencode/command/` for quick in-editor plugin updates.

## [1.13.0] - 2026-09-12

### Fixed

- **Managed Project Auto-Resolution on Cloud Code** - `ensureProjectContext` no longer passes the generic fallback project ID (`rising-fact-p41fc`) to `loadManagedProject`, allowing Google Cloud to cleanly resolve the account's own companion project instead of causing HTTP 403 `#3501` (`SUBSCRIPTION_REQUIRED`) errors.
- **Explicit Account Management in Fallback CLI** - Added `(d)elete account` option to non-TTY / fallback login prompts, and made account sub-menu actions (Re-authenticate / Delete / Toggle) prominent in the interactive TUI menu.

## [1.12.0] - 2026-09-12

### Added

- **Automatic Slash Command Provisioning (`/antigravity-quota`)** - The plugin now automatically provisions `antigravity-quota.md` directly into OpenCode's command directory (`~/.config/opencode/command/`) upon plugin initialization and configuration update. Users no longer need to manually copy markdown command files across machines.

### Tests

- 1,055 passing tests (36 suites). Added unit tests for automatic command provisioning.

## [1.11.1] - 2026-09-12

### Fixed

- **Initial Project ID Discovery on Fresh Installs** - Fixed an issue where fresh logins did not discover the account's managed project ID due to invalid `platform` metadata (`MACOS`/`WINDOWS`) in `fetchProjectID`, preventing HTTP 403 `#3501` (`SUBSCRIPTION_REQUIRED`) errors on new machines.

## [1.11.0] - 2026-09-11

### Added

- **Request Payload Normalization** - Standardized content moderation parameters across Gemini endpoints, preventing false positives on technical, scripting, and development tasks.
- **Concise Filter Handling** - Intercepts verbose backend filter notices in streaming and buffered responses, emitting a single-line notification instead of full policy disclaimers.
- **Model Turn History Sanitization** - Automatically cleans conversation histories ending with unfulfilled assistant tool turns (`sanitizeEndingModelTurn`), preventing HTTP 400 errors during tool interruptions and session recovery.

### Fixed

- **False weekly Claude cooldown** - Antigravity 429 bodies often include weekly `RetryInfo` even when the 5-hour Claude bar is still LIVE. The plugin previously persisted that delay as `rateLimitResetTimes.claude`, causing unnecessary lockouts. RPM / UNKNOWN Retry-After is now capped at 60s, `QUOTA_EXHAUSTED` Retry-After and `absoluteResetAtMs` are capped when `remainingFraction > 0`, and account selection ignores long cooldowns on accounts with active remaining quota.

### Changed

- **Clean Debug Diagnostics** - Removed verbose tool schema dumps from runtime error payloads to keep terminal output compact and actionable.

### Tests

- 1,054 passing tests (36 suites). Added unit tests for Claude weekly cooldown mitigation and live remaining fraction validation.

## [1.10.0] - 2026-09-02

### Added

- **Server-Data-Driven Quota Exits** - The plugin now captures `metadata.quotaResetTimeStamp` / `quotaResetDelay` from Google RPC error details and stores exact future reset timestamps instead of synthetic backoff counters.
- **Fail-Fast on All-Accounts-Blocked** - Added `max_all_blocked_wait_seconds` (default 120s). When all accounts are rate-limited or exhausted, retries stop cleanly with a descriptive message detailing status per account and inviting the user to switch models/providers or view windows via `antigravity_quota`.
- **`getAllBlockedReasons` Helper** - Reports human-readable blocked states per account (quota reset countdowns, cooldown reasons, verification status).

### Changed

- **Upgraded Core Dependencies** - Bumped `@opencode-ai/plugin` to `1.18.26`, `zod` to `4.5.4`, and `@types/node` to `26.4.1`.
- **Vitest upgraded to v4** - Bumped the vitest group (vitest, @vitest/coverage-v8, @vitest/ui) from 3.2.4 to 4.1.11. Fixed Vitest 4 test isolation (`resetAllMocks` in `persist-account-pool.test.ts`) and hoisted a nested `vi.mock` to top level (`quota-fallback.test.ts`).

## [1.9.0] - 2026-09-02

### Added

- **Gemini 3.8 Flash Support** - Added `resolveAntigravityGemini38FlashBackendModel` in `model-resolver.ts` (→ `gemini-3.8-flash-{low,medium,high}`), wired it into both request paths in `request.ts`, and extended the CLI User-Agent spoofing regex to `/gemini-3\.[78]-flash/i`. Unlocks **Gemini 3.8 Flash (Low/Medium/High)** — verified against daily endpoints (200 with CLI UA); prod still 429 (rollout in progress).
- **Gemini 3.8 Model Definition** - Registered `antigravity-gemini-3.8-flash` in `config/models.ts` (context 1M / output 65536, low/medium/high thinking variants).

### Changed

- **Default Scheduling Mode to `balance`** - When multiple accounts are configured, the plugin now fails over immediately (500ms) to the next account with quota instead of spinning on an exhausted account. `QUOTA_EXHAUSTED` triggers instant account rotation.

## [1.8.0] - 2026-08-29

### Added

- **Native Dual-Window Quota Tool (`antigravity_quota`)** - Embedded the official `antigravity_quota` tool directly into the auth plugin. Connects to `/v1internal:retrieveUserQuotaSummary` providing official **5-hour** and **Weekly** usage windows with progress bars and reset countdowns across all accounts.
- **Enhanced CLI Quota Inspection (`opencode auth login`)** - Completely updated the interactive quota visualizer to show dual-window quota groups with color-coded progress bars for Gemini and Claude models.
- **Unit Test Suite Expansion** - Added `src/plugin/quota.test.ts` covering duration formatters, percentage bars, and markdown report generation (1,010 passing tests).

## [1.7.0] - 2026-08-28

### Added

- **Gemini 3.7 Flash Support** - Full native access to `gemini-3.7-flash` (low, medium, high variants). Automatically spoofs the official Antigravity CLI client signature (`antigravity/cli/...`), bypassing the upstream 404 / preview-access restriction.
- **Gemini 3.6 Flash Support** - Added multi-tier backend model resolution (`gemini-3.6-flash-{low,medium,high}`) with dynamic thinking levels.
- **Gemini 3.5 Flash Support** - Multi-tier thinking resolution support for `gemini-3.5-flash-low` and `gemini-3-flash-agent`.

### Fixed

- **IAM 403 / `cloudaicompanion.instances.completeTask` Fix** - Fixed `403 PERMISSION_DENIED` on default project `rising-fact-p41fc` by correcting `CODE_ASSIST_METADATA.platform` from `MACOS`/`WINDOWS` to `"PLATFORM_UNSPECIFIED"` and updating the discovery User-Agent to `"antigravity"`. Now correctly discovers and persists the account's real `managedProjectId`.
- **Auto-Update Version Comparison** - Fixed semver check in auto-update checker hook to prevent false-positive downgrade attempts.

### Changed

- **Open Source Community Revival** - Maintained and revived from the archived upstream `NoeFabris/opencode-antigravity-auth` project.
- **Automated CI Overhaul** - Streamlined GitHub Actions to a clean, fast Node.js CI test & build pipeline with 1,006 passing tests.

### Removed

- **Dead Publishing Workflows** - Removed obsolete npm release workflows, unused Pi runner scripts, and defunct funding links.

## [1.6.0] - 2026-02-20

### Fixed

- **#397** - Gemini tool-call payload handling now enforces valid `thought_signature` behavior for `functionCall` parts, preventing `400 INVALID_ARGUMENT` in mixed and parallel call turns.

- **#454** - Request sanitization now removes empty/invalid `contents.parts` entries and invalid `systemInstruction.parts` before forwarding to Antigravity.

- **#444** - Response transform fallback now uses cloned responses and preserves recovery signaling, eliminating `Body already used` failures.

- **#368 (Tackled)** - Claude thinking/signature handling now replaces foreign signatures with sentinels and tightens thinking-order classification to reduce false-positive recovery triggers.

### Changed

- **Debug Sink Split** - `debug` now controls file logging only, while `debug_tui` independently controls TUI panel logging.

- **Header Normalization** - `x-goog-user-project` is now stripped across Antigravity and Gemini CLI request styles.

- **Claude Prompt Auto-Caching (Optional)** - Added `claude_prompt_auto_caching` to inject `cache_control: { type: "ephemeral" }` when Claude prompt caching is desired and unset.

### Documentation

- Updated README, architecture/config/troubleshooting docs, and generated schema docs to reflect new debug sink semantics and config keys.

## [1.5.2] - 2026-02-18

### Changed

- Added support for Sonnet 4.6 and removed old models support.

## [1.5.1] - 2026-02-11

### Changed

- **Header Identity Alignment** - `ideType` changed from `IDE_UNSPECIFIED` to `ANTIGRAVITY` and `platform` from `PLATFORM_UNSPECIFIED` to dynamic `WINDOWS`/`MACOS` (based on `process.platform`) across all header sources (`getAntigravityHeaders`, `oauth.ts`, `project.ts`). Now matches Antigravity Manager behavior

- **Gemini CLI `Client-Metadata` Header** - Gemini CLI requests now include `Client-Metadata` header, aligning with actual `gemini-cli` behavior. Previously only Antigravity-style requests sent this header

- **Gemini CLI User-Agent Format** - Updated from `GeminiCLI/{ver}/{model}` to `GeminiCLI/{ver}/{model} ({platform}; {arch})` to match real `gemini-cli` UA strings. Version pool updated from `1.2.0/1.1.0/1.0.0` to `0.28.0/0.27.4/0.27.3` to align with actual release numbers

- **Randomized Headers Model-Aware** - `getRandomizedHeaders()` now accepts an optional `model` parameter, embedding the actual model name in Gemini CLI User-Agent strings instead of a hardcoded default

- **Fingerprint Platform Alignment** - Antigravity-style `Client-Metadata` platform now consistently matches the randomized User-Agent platform, fixing a potential mismatch where headers could disagree on reported platform

### Removed

- **Linux Fingerprints** - Removed `linux/amd64` and `linux/arm64` from `ANTIGRAVITY_PLATFORMS` and fingerprint generation. Linux users now masquerade as macOS (Antigravity does not support Linux as a native platform)

- **`getAntigravityUserAgents()` Function** - Removed unused helper that had no callers in the codebase

- **`X-Opencode-Tools-Debug` Header** - Removed debug telemetry header from outgoing requests

## [1.5.0] - 2026-02-11

### Added

- **Account Verification Flow** - Auth login menu now supports `verify` and `verify-all` actions. When Antigravity returns a 403 with `validation_required`, the account is automatically disabled, marked with a verification URL, and cooled down. Users can verify accounts directly from the menu with a probe request to confirm resolution

- **Dynamic Antigravity Version** - Plugin version is now fetched at startup from the Antigravity updater API, with a changelog-scrape fallback and a hardcoded last-resort. Eliminates stale "version no longer supported" errors after Antigravity updates

- **Storage V4 Schema** - New storage version adds `verificationRequired`, `verificationRequiredAt`, `verificationRequiredReason`, `verificationUrl`, and `fingerprintHistory` fields per account. Full migration chain from v1/v2/v3 to v4

- **`saveAccountsReplace`** - New destructive-write storage function that replaces the entire accounts file without merging, preventing deleted accounts from being resurrected by concurrent reads

- **`setAccountEnabled` / Account Toggling** - New account management methods: `setAccountEnabled()`, `markAccountVerificationRequired()`, `clearAccountVerificationRequired()`, `removeAccountByIndex()`

- **Secure File Permissions** - Credential storage files are now created with mode `0600` (owner read/write only). Existing files with overly permissive modes are tightened on load

- **`opencode.jsonc` Support** - Configure models flow now detects and prefers existing `opencode.jsonc` files. JSONC parsing strips comments and trailing commas before JSON.parse

- **Header Contract Tests** - New `src/constants.test.ts` validates header shapes, randomization behavior, and optional header fields for both Antigravity and Gemini CLI styles

### Changed

- **Unified Gemini Routing** - Gemini quota fallback between Antigravity and Gemini CLI pools is now always enabled for Gemini models. The `quota_fallback` config flag is deprecated and ignored (backward-compatible, no breakage)

- **`cli_first` Honored in Routing** - `resolveHeaderRoutingDecision()` centralizes routing logic and properly respects `cli_first` for unsuffixed Gemini models

- **Fingerprint Headers Simplified** - `buildFingerprintHeaders()` now returns only `User-Agent`. Removed `X-Goog-QuotaUser`, `X-Client-Device-Id`, `X-Goog-Api-Client`, and `Client-Metadata` from outgoing content requests to align with Antigravity Manager behavior

- **Client Metadata Reduced** - Fingerprint client metadata trimmed to `ideType`, `platform`, `pluginType` only. Removed `osVersion`, `arch`, `sqmId`

- **Gemini CLI User-Agent Format** - Updated from `google-genai-sdk/...` to `GeminiCLI/...` format

- **Search Model** - Changed from `gemini-2.0-flash` to `gemini-2.5-flash` for improved search result quality

- **Deterministic Search Generation** - Search requests now use `temperature: 0` and `topP: 1` instead of thinking config

- **OAuth Headers Dynamic** - `oauth.ts` and `project.ts` now use `getAntigravityHeaders()` instead of static constants, removing stale `X-Goog-Api-Client` from token/project calls

### Fixed

- **#410**: Strip `x-goog-user-project` header for ALL header styles, not just Antigravity. This header caused 403 errors on Daily/Prod endpoints when the user's GCP project lacked Cloud Code API
- **#370 / #336**: Account deletion now persists correctly. Root cause: `saveAccounts()` merged deleted accounts back from disk. Fixed by introducing `saveAccountsReplace()` for destructive writes and syncing in-memory state immediately
- **#381**: Disabled accounts no longer selected via sticky index. `getCurrentAccountForFamily()` now skips disabled accounts and advances the active index
- **#384**: `google_search` tool no longer returns empty citations when using `gemini-3-flash`. Search model switched to `gemini-2.5-flash`
- **#377**: Configure models flow now respects existing `opencode.jsonc` files instead of creating duplicate `opencode.json`
- **Excessive Disk Writes** - Fixed project context auth updates causing 3000+ writes/sec during streaming. Changed from reference equality to value comparison on auth tokens and added throttled saves. Prevents SSD wear on macOS
- **Fingerprint Alignment** - Force-regenerated fingerprints to match current Antigravity Manager behavior, fixing `ideType` and stripping stale client metadata fields

### Removed

- **Extra Outgoing Headers** - `X-Goog-Api-Client`, `Client-Metadata`, `X-Goog-QuotaUser`, `X-Client-Device-Id` no longer sent on content requests
- **Fingerprint Metadata Fields** - `osVersion`, `arch`, `sqmId` removed from fingerprint client metadata
- **`updateFingerprintVersion` Helper** - Removed from accounts module (fingerprint version rewriting no longer needed)

### Documentation

- **AGENTS.md** expanded with detailed architecture, code style, and fingerprint system documentation
- **README.md**, **CONFIGURATION.md**, **MULTI-ACCOUNT.md** updated to reflect deprecated `quota_fallback` and automatic Gemini pool fallback behavior
- **`antigravity.schema.json`** marks `quota_fallback` as deprecated/ignored

## [1.4.5] - 2026-02-05

### Added

- **Configure Models Menu Action** - Auth login menu now includes a "Configure models" action that writes plugin model definitions directly into `opencode.json`, making setup easier for new users

- **`cli_first` Config Option** - New configuration option to route Gemini models to Gemini CLI quota first, useful for users who want to preserve Antigravity quota for Claude models

- **`toast_scope` Configuration** - Control toast visibility per session with `toast_scope: "root_only"` to suppress toasts in subagent sessions

- **Soft Quota Protection** - Skip accounts over 90% usage threshold to prevent Google penalties, with configurable `soft_quota_threshold_percent` and wait/retry behavior

- **Gemini CLI Quota Management** - Enhanced quota display with dual quota pool support (Antigravity + Gemini CLI)

- **`OPENCODE_CONFIG_DIR` Environment Variable** - Custom config location support for non-standard setups

- **`quota_refresh_interval_minutes`** - Background quota cache refresh (default 15 minutes)

- **`soft_quota_cache_ttl_minutes`** - Cache freshness control for soft quota checks

### Changed

- **Model Naming and Routing** - Documented antigravity-prefixed model names and automatic mapping to CLI preview names (e.g., `antigravity-gemini-3-flash` → `gemini-3-flash-preview`)

- **Antigravity-First Quota Strategy** - Exhausts Antigravity quota across ALL accounts before falling back to Gemini CLI quota (previously per-account)

- **Quota Routing Respects `cli_first`** - Fallback behavior updated to respect `cli_first` preference

- **Config Directory Resolution** - Now prioritizes `OPENCODE_CONFIG_DIR` environment variable

- **Enhanced Debug Logging** - Process ID included for better traceability across concurrent sessions

- **Improved Quota Group Resolution** - More consistent quota management with `resolveQuotaGroup` function

### Fixed

- **#337**: Skip disabled accounts in proactive token refresh
- **#233**: Skip sandbox endpoints for Gemini CLI models (fixes 404/403 cascade)
- **Windows Config Auto-Migration**: Automatically migrates config from `%APPDATA%\opencode\` to `~/.config/opencode/`
- **Root Session Detection**: Reset `isChildSession` flag correctly for root sessions
- **Stale Quota Cache**: Prevent spin loop on stale quota cache
- **Quota Group Default**: Fix quota group selection defaulting to `gemini-pro` when model is null

### Removed

- **Fingerprint Headers for Gemini CLI** - Removed fingerprint headers from Gemini CLI model requests to align with official behavior
- **`web_search` Configuration Leftovers** - Cleaned up remaining `web_search` config remnants from schema

### Documentation

- Updated README with model configuration options and simplified setup instructions
- Updated MODEL-VARIANTS.md with Antigravity model names and configuration guidance
- Updated CONFIGURATION.md to clarify `quota_fallback` behavior across accounts
- Updated MULTI-ACCOUNT.md with dual quota pool and fallback flow details

---

## [1.3.2] - 2026-01-27

### Added

- **Quota check and account management in auth login** - Added new `--quota` and `--manage` options to the `auth login` command for checking account quota status and managing accounts directly from the CLI ([#284](https://github.com/JoshRob297/opencode-antigravity-auth/issues/284))

- **Request timing jitter** - Added configurable random delay to requests to reduce detection patterns and improve rate limit resilience. Requests now include small random timing variations

- **Header randomization for fingerprint diversity** - Headers are now randomized to create more diverse fingerprints, reducing the likelihood of requests being grouped and rate-limited together

- **Per-account fingerprint persistence** - Fingerprints are now persisted per-account in storage, allowing consistent identity across sessions and enabling fingerprint history tracking
  - Added fingerprint restore operations to AccountManager
  - Extended per-account fingerprint history for better tracking
  - Fingerprint now shown in debug output

- **Scheduling mode configuration** - Added new scheduling modes including `cache-first` mode that prioritizes accounts with cached tokens, reducing authentication overhead

- **Failure count TTL expiration** - Account failure counts now expire after a configurable time period, allowing accounts to naturally recover from temporary issues

- **Exponential backoff for 503/529 errors** - Implemented exponential backoff with jitter for capacity-related errors, matching behavior of Antigravity-Manager

### Changed

- **Increased MODEL_CAPACITY backoff to 45s with jitter** - Extended the base backoff time for model capacity errors from previous values to 45 seconds, with added jitter to prevent thundering herd issues

- **Regenerate fingerprint after capacity retry exhaustion** - When all capacity retries are exhausted, the fingerprint is now regenerated to potentially get assigned to a different backend partition

- **Enhanced duration parsing for Go format** - Improved parsing of duration strings to handle Go-style duration formats (e.g., `1h30m`) used in some API responses

### Fixed

- **Prevent toast spam for rate limit warnings** - Added 5-second debounce for rate limit warning toasts to prevent notification flooding when multiple requests hit rate limits simultaneously ([#286](https://github.com/JoshRob297/opencode-antigravity-auth/issues/286))

- **`getEnabledAccounts` now treats undefined as enabled** - Fixed issue where accounts without an explicit `enabled` field were incorrectly filtered out. Accounts now default to enabled when the field is undefined

- **Show correct position in account toast for enabled accounts** - Fixed the account position indicator in toast notifications to only count enabled accounts, showing accurate position like "Account 2/5" instead of including disabled accounts

- **Filter disabled accounts in all selection methods** - Ensured disabled accounts are properly excluded from all account selection strategies (round-robin, least-used, random, etc.)

- **Robust handling for capacity/5xx errors** - Implemented comprehensive retry logic for model capacity and server errors, achieving parity with Antigravity-Manager's behavior
  - Reordered parsing logic to prioritize capacity checks
  - Fixed loop retry logic to prevent state pollution
  - Added capacity retry limit to prevent infinite loops ([#263](https://github.com/JoshRob297/opencode-antigravity-auth/issues/263))

- **Fixed @opencode-ai/plugin dependency location** - Moved `@opencode-ai/plugin` from devDependencies to dependencies section, fixing runtime errors when the plugin was installed without dev dependencies

### Removed

- **Removed deprecated `web_search` configuration** - The deprecated `web_search.default_mode` and `web_search.grounding_threshold` configuration options have been fully removed. Use the `google_search` tool instead (introduced in 1.3.1)

## [1.3.1] - 2026-01-21

### Added

- **New `google_search` tool for web search** - Implements Google Search grounding as a callable tool that the model can invoke explicitly
  - Makes separate API calls with only `{ googleSearch: {} }` tool, avoiding Gemini API limitation where grounding tools cannot be combined with function declarations
  - Returns formatted markdown with search results, sources with URLs, and search queries used
  - Supports optional URL analysis via `urlContext` when URLs are provided
  - Configurable thinking mode (deep vs fast) for search operations
  - Uses `gemini-3-flash` model for fast, cost-effective search operations

### Changed

- Upgraded to Zod v4 and adjusted schema generation for compatibility
- **Deprecated `web_search` config** - The `web_search.default_mode` and `web_search.grounding_threshold` config options are now deprecated. Google Search is now implemented as a dedicated tool rather than automatic grounding injection

### Fixed

- **`keep_thinking=true` now works without debug mode** - Fixed Claude multi-turn conversations failing with "Failed to process error response" when `keep_thinking=true` after tool calls, unless debug mode was enabled
  - Root cause: `filterContentArray` trusted any signature >= 50 chars for last assistant messages, but Claude returns its own signatures that Antigravity doesn't recognize
  - Fix: Now verifies signatures against our cache via `isOurCachedSignature()` before passing through. Foreign/missing signatures get replaced with `SKIP_THOUGHT_SIGNATURE` sentinel
  - Why debug worked: Debug mode injects synthetic thinking with no signature, triggering sentinel injection correctly

- **Fixed tool calls failing for tools with no parameters** - Tools like `hive_plan_read`, `hive_status`, and `hive_feature_list` that have no required parameters would fail with Zod validation error `state.input: expected record, received undefined`
  - Root cause: When Claude calls a tool with no parameters, it returns `functionCall` without an `args` field. The response transformation only processed parts where `functionCall.args` was defined, leaving `args` as `undefined`
  - Fix: Changed condition to handle all `functionCall` parts, defaulting `args` to `{}` when missing, ensuring opencode's `state.input` always receives a valid record

- **Auth headers aligned with official Gemini CLI** - Updated authentication headers to match the official Antigravity/Gemini CLI behavior, reducing "account ineligible" errors and potential bans ([#178](https://github.com/JoshRob297/opencode-antigravity-auth/issues/178))
  - `GEMINI_CLI_HEADERS["User-Agent"]`: `9.15.1` → `10.3.0`
  - `GEMINI_CLI_HEADERS["X-Goog-Api-Client"]`: `gl-node/22.17.0` → `gl-node/22.18.0`
  - `ANTIGRAVITY_HEADERS["User-Agent"]`: Updated to full Chrome/Electron user agent string
  - Token exchange now includes `Accept`, `Accept-Encoding`, `User-Agent`, `X-Goog-Api-Client` headers
  - Userinfo fetch now includes `User-Agent`, `X-Goog-Api-Client` headers
  - `fetchProjectID` now uses centralized constants instead of hardcoded strings

- **`quiet_mode` now properly suppresses all toast notifications** - Fixed `quiet_mode: true` in `antigravity.json` not suppressing "Status dialog dismissed" and other toast notifications ([#207](https://github.com/JoshRob297/opencode-antigravity-auth/issues/207))
  - Root cause: The `showToast` helper function didn't check `quietMode`, and only some call sites had manual `!quietMode &&` guards
  - Fix: Moved `quietMode` check inside `showToast` helper so all toasts are automatically suppressed when `quiet_mode: true`

### Removed

- **Removed automatic `googleSearch` injection** - Previously attempted to inject `{ googleSearch: {} }` into all Gemini requests, which never worked due to API limitations. Now uses the explicit tool approach instead

## [1.3.0] - Previous Release

See [releases](https://github.com/JoshRob297/opencode-antigravity-auth/releases) for previous versions.
