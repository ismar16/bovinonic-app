# Revisión funcional: formularios, catálogos y lotes

Fecha: 16 de octubre de 2026.

Las pruebas del navegador usaron una finca DEMO con SQLite en memoria y ocho animales ficticios. No se ingresaron datos de prueba en Supabase.

## Cambios

- Potreros, propietarios y fierros tienen listados, altas y edición en vistas independientes dentro de Catálogos. La edición conserva sus identificadores y relaciones con el hato.
- Lotes tiene listado, ficha y formulario para agregar o quitar animales existentes. Cada animal tiene como máximo un lote; lote y potrero son independientes.
- Ingreso de varios animales permite hasta 200 filas, omite filas vacías, detecta aretes repetidos y aplica lote, potrero, propietario y fierro comunes. El guardado local usa una sola transacción.
- El hato permite filtrar por lote; las fichas y el formulario individual muestran la asignación. El CSV incluye lote, potrero, propietario y fierro.
- Formularios de animales, estado, pesaje, ordeño, sanidad, reproducción y usuarios usan el mismo diseño, con etiquetas, errores, bloqueo de doble envío y confirmación de guardado.
- Reportes, alertas y ajustes usan la presentación de la finca. El acceso rápido se oculta durante la captura para no tapar botones en teléfono.
- Las rutas protegidas restauran la sesión antes de mostrar sus datos. Una sesión verificada recientemente puede abrir los datos locales cuando la API no responde; un rechazo explícito del servidor no habilita ese acceso.
- La sincronización admite reintentos después de una caída temporal de la API. Conserva pendientes cuando falla el envío o se intenta cambiar de sesión.
- El servidor valida fechas, sexo/categoría, progenitores y pertenencia de lotes a la finca. Al modificar un tratamiento se recalcula o elimina su fecha de retiro.
- La renovación de sesión guarda también la cookie de renovación rotada. Crear usuarios valida la contraseña y evita asociar una cuenta existente por coincidencia de nombre.

## Comprobaciones

| Recorrido | Resultado |
| --- | --- |
| Crear lote con dos animales existentes | Guardado y confirmado en la API local |
| Registrar dos animales nuevos en ese lote | Cuatro integrantes, sin cambiar el potrero de los anteriores |
| Arete repetido en ingreso de varios | Error visible; no guarda parcialmente |
| Editar integrantes del lote | Añadir y retirar confirmados en la API |
| Editar propietario: nombre, identificación y teléfono | Listado y API muestran los cambios |
| Registrar tratamiento, pesaje y servicio | Guardado local y confirmación en la API |
| Actualizar un ordeño del mismo día y turno con 9,25 L | Un único registro, actualizado a 9.25 L |
| Exportar hato | CSV de ocho animales, cuatro con lote y doce columnas |
| Recargar la interfaz con la API detenida | Conserva la sesión y muestra los ocho animales en modo campo |
| Revisión móvil de 11 vistas | Sin desbordamiento horizontal a 320 px; revisión visual adicional a 390 px |
| Vista de lotes en escritorio | Revisada a 1280 px |
| Errores de consola en los recorridos con API activa | Ninguno |
| Pruebas automáticas | 28 de Django y 22 del cliente aprobadas |
| Svelte/TypeScript | Sin errores ni advertencias |
| Migraciones | Sin cambios de modelo pendientes de generar |

La compilación local genera cliente, servidor y service worker. El empaquetado del adaptador de Vercel falla en Windows por permisos para crear enlaces simbólicos (EPERM). El empaquetado de producción se verifica por separado en Vercel, que usa Linux.

## Límites de la revisión

- No se certifica toda la lógica ganadera ni el rendimiento con el volumen real de producción.
- La prueba de desconexión detuvo la API; queda probar instalación y reapertura completamente sin red en los teléfonos de campo.
- La escritura local de una operación es indivisible. El envío se divide en grupos de 20 registros y puede completarse en varias solicitudes; los pendientes se conservan para reintentar.
- Los conflictos entre dispositivos siguen aplicando la última copia enviada y mostrando un aviso; no hay selector de versiones.
- El registro de un servicio calcula fechas orientativas, no confirma preñez.
- La edición de eventos históricos de producción, sanidad y reproducción no está incorporada en esta entrega; la edición completa solicitada para catálogos y composición de lotes sí está disponible.
- El despliegue debe ejecutar la migración `livestock.0004` antes de utilizar lotes. El comando de construcción de Render ya incluye `migrate --noinput`.

## Reinicio autorizado de datos de prueba

El reinicio se prepara con `reset_test_data` en modo de consulta y se ejecuta
solamente con `--execute`, la finca concreta, el usuario a conservar y los
conteos esperados. Conserva la contraseña del administrador, vacía los datos
operativos, elimina los otros usuarios y reemplaza nombre y ubicación de prueba.
No crea respaldos. El proceso es transaccional y rechaza instalaciones con más
de una finca o conteos distintos a los revisados.

Cada reinicio incrementa una versión de datos. La sincronización consulta esa
versión antes de enviar pendientes; al detectar un reinicio, descarta la copia
local anterior y descarga la finca vacía. Las versiones anteriores de la
aplicación no pueden subir registros con un marcador antiguo. El servidor
bloquea reinicio y escrituras concurrentes usando la misma fila de finca.
Las copias en dispositivos desconectados se limpian cuando vuelven a conectarse
con la versión actualizada de la aplicación.

Validación adicional: pruebas de simulación, ejecución y cancelación del
reinicio; bloqueo de clientes antiguos y permisos del estado de sincronización;
limpieza de pendientes antes de subirlos, conservación de nuevos datos,
reintentos sin red y rechazo de retrocesos de versión. Resultado: 33 pruebas
Django y 26 del cliente aprobadas; Svelte/TypeScript sin diagnósticos.

## Envío automático después de guardar

Un guardado local confirmado programa un intento de sincronización después de
1,5 segundos sin nuevos guardados. Los cambios consecutivos se agrupan. Si hay
un envío o cambio de sesión en curso, el intento espera a que termine; una
edición guardada durante un envío se manda en el siguiente. El retorno de la
conexión, volver a una pestaña visible y el temporizador de 60 segundos también
activan intentos. Una falla conserva los pendientes y no genera un bucle de
reintentos inmediatos. Los temporizadores y suscripciones se eliminan al cerrar
la interfaz. El tiempo total de confirmación depende de la respuesta del servidor.

Pruebas del cliente: 31 aprobadas, incluidas agrupación de guardados, cambios
durante una subida lenta, reconexión, retorno a la aplicación, intento periódico
y cancelación de temporizadores. Los formularios indican el envío automático.

## Acuerdos de manejo en otras fincas

Se incorporan acuerdos independientes de la propiedad y de los lotes de manejo,
con propietario, responsable, finca externa, moneda NIO/USD, fechas, condiciones,
animales y gastos pagados. Las modalidades son ganancia de peso, valor completo
de venta, valor de venta de crías y pasto alquilado. El reparto físico de crías y
el cálculo automático del alquiler por mes/cabeza no forman parte de esta entrega.

La ganancia de peso conserva un peso inicial individual y usa pesos/precios
finales por animal. Los gastos se descuentan antes del reparto y se reembolsan a
quien los pagó. El valor inicial corresponde al propietario. Los totales de las
dos partes suman el valor de venta; los redondeos conservan los centavos. El
servidor calcula con Decimal y el cliente con enteros BigInt; comparten siete
casos de prueba, incluidos pérdidas, porcentajes distintos y centavos impares.
El cierre con saldo negativo requiere una confirmación explícita que se renueva
al modificar datos del cálculo.

El acuerdo se sincroniza como una unidad indivisible. El servidor valida finca,
animales, importes, fechas y gastos; rechaza animales en dos acuerdos en curso y
bloquea modificaciones después de liquidar. La liquidación del servidor ignora
los totales calculados enviados por el cliente. Los acuerdos y sus importes se
reservan al administrador. El hato identifica la finca externa mientras el
acuerdo está en curso y la ficha conserva los enlaces a su historial.

Las liquidaciones no ejecutan pagos ni marcan animales como vendidos. Los gastos
son importes efectivamente pagados e ingresados manualmente; no se importan
tratamientos sanitarios sin costo. Un acuerdo con varios animales se liquida
completo; para liquidaciones independientes se crea uno por animal. Puede
descargarse un CSV con condiciones, pesos, precios, gastos y liquidación.

Comprobado en navegador con una finca DEMO y SQLite en memoria:

- Crear un acuerdo, tomar el peso inicial del historial y enviarlo automáticamente.
- Filtrar el animal en otras fincas y abrir el acuerdo desde su ficha.
- Editar, agregar un gasto médico, liquidar y confirmar en la API local.
- Ejemplo de 180 a 280 kg, C$100/kg y C$1.000 de medicamentos: saldo C$9.000,
  partes C$4.500; total propietario C$23.500 y responsable C$4.500.
- Exportar el CSV y verificar esos importes en el archivo descargado.
- Pasto alquilado: gasto adelantado por el responsable de C$500, reembolso C$500,
  sin reparto de ganancia ni pesos de venta obligatorios.
- Bloqueo de la ruta de edición de un acuerdo liquidado.
- Renovación de la confirmación de pérdida al cambiar un precio.
- Listado, captura con animales/gastos, detalle y cierre a 320 px sin desbordamiento;
  revisión visual del detalle de liquidación a 1280 px.

Estas pruebas no introdujeron registros ficticios en producción. Validación:
41 pruebas Django, 35 del cliente y comprobación Svelte/TypeScript.


## Ventas y cobros — 16/10/2026

Implementado el plan de PLAN_VENTAS.md. Ventas de uno o varios animales con comprador, fecha, moneda, kg, precio individual y gastos adicionales; comprobantes CSV, historial y filtros por saldo. Abonos append-only con control de saldo y recuperación de pendientes consultando el recibo autoritativo. El estado Vendido se registra desde Ventas y se protege de reactivaciones cuando existe comprobante confirmado.

Acuerdos: liquidación por animal con gastos específicos y reparto igualitario de gastos comunes, asignando centavos de forma estable. Se protegen condiciones y gastos originales desde la primera venta; los gastos posteriores se cargan en la siguiente venta. El último animal cierra el acuerdo y sus totales suman los recibos individuales. Las actualizaciones parciales cambian updated_at para su descarga incremental. Las ventas no registran pagos entre las partes: los abonos son cobros al comprador.

Verificación:
- Backend: 54 pruebas correctas, incluidas ventas duplicadas, atomicidad y rollback del inventario, ventas parciales, gastos/pérdidas, reintentos, permisos, recuperación de recibos y cobros sin exceder el saldo. Migraciones sin cambios pendientes.
- Frontend: 41 pruebas correctas; cálculos coincidentes con servidor, asignación de centavos, restricciones de ventas, conservación de pendientes, corrección sin duplicar registros y recuperación de respuestas perdidas.
- Svelte/TypeScript: 0 errores y 0 advertencias.
- Navegador con API SQLite en memoria: primera venta 280 kg × C$100 = C$28,000, gasto común asignado C$500.01, propietario C$23,250.01 y responsable C$4,749.99; segundo animal 300 kg × C$100 = C$30,000, gasto C$500.00. Acuerdo final C$58,000, gastos C$1,000.01, propietario C$47,500.01 y responsable C$10,499.99. Abono C$10,000 confirmado y saldo C$18,000 en la primera venta.
- Formulario y detalle revisados a 320 px, sin desbordamiento horizontal; revisión visual de escritorio a 1280 px.
- Datos exclusivamente ficticios en API de prueba aislada. No se modificó la base de producción ni se desplegó esta entrega.

Límites de esta entrega: ventas por kg, sin facturación fiscal, conversión monetaria ni anulaciones de ventas o abonos confirmados. El historial previo marcado como vendido se conserva sin inventar importes retroactivos. Ver PLAN_VENTAS.md para alcance y recorrido.


## Gastos posteriores — 16/10/2026

Se añadió SaleExpense como registro independiente sincronizable y limitado al administrador. La migración livestock.0007 crea la tabla sin alterar ventas existentes. Las liquidaciones se recalculan desde las condiciones originales y los gastos acumulados; se conservan el comprobante original, abonos y saldo del comprador. Cada nuevo gasto actualiza el marcador de la venta y del acuerdo para la descarga incremental. Se admiten gastos olvidados anteriores a la venta. Se mantiene la protección de registros confirmados y la revisión de pendientes.

Validación: 60 pruebas backend y 45 frontend correctas; Svelte/TypeScript sin errores ni advertencias. Pruebas de atomicidad, reintentos, inmutabilidad, pertenencia a la venta y finca, permisos, pérdida con confirmación estricta, gastos pagados por ambas partes, venta propia, pasto alquilado y acuerdos parciales/cerrados. Se verificó que una descarga de un comprobante ya ajustado no vuelve a descontar los mismos gastos.

Navegador con SQLite en memoria: venta DEMO confirmada de 280 kg × C$100 = C$28,000, abono C$10,000 y saldo C$18,000. Se agregó un gasto posterior de medicamentos por C$1,000 pagado por el propietario: ganancia neta C$9,000, propietario C$23,500 y responsable C$4,500. Confirmado automáticamente, con historial; el acuerdo cerrado reflejó los nuevos importes y el abono/saldo permanecieron iguales. Formulario de móvil a 320 px sin desbordamiento; la confirmación de pérdidas se desmarca al modificar el importe.


## Producción total diaria de leche — 16/10/2026

El acceso principal de ordeño registra fecha, litros totales de la finca y observaciones opcionales, sin elegir animales. Admite cero litros y correcciones de días anteriores. El historial permite consultar/editar cada fecha. El ordeño individual se conserva como opción secundaria en /milking/individual.

DailyMilkProduction tiene un registro único por finca y fecha; la migración production.0002 solo crea tabla e índices, sin modificar ordeños existentes. La sincronización permite al operador registrar el total, conserva registros offline y fusiona UUID de distintos dispositivos por finca/fecha sin sumar los litros. Reintentos son idempotentes. No se permite reutilizar un UUID para otra finca o fecha.

Inicio, reportes y CSV de totales usan el total declarado de la finca cuando existe para ese día, incluido cero. En fechas sin total se usa la suma de ordeños individuales. Los registros individuales se conservan como detalle separado, sin inventar distribución por animal ni turnos para los totales diarios. El reporte se actualiza con los cambios de la base local y dispone de exportación de totales por período. La exportación individual anterior queda identificada como ordeños por animal.

Validación: 65 pruebas backend y 49 frontend correctas; Svelte/TypeScript sin errores ni advertencias. Se verificaron permisos, fechas, importes, cero, límites, aislamiento entre fincas, transacciones, reintentos, fusión entre dispositivos y correcciones pendientes durante un envío. Los cálculos incluyen pruebas de centavos exactos y prioridad del total diario sobre la suma individual.

QA en navegador con SQLite en memoria: existían 15 L de detalle individual. Guardar 125.50 L como total de finca produjo un reporte de 125.50 L, conservando los 15 L como detalle sin sumarlos. Se corrigió a 130.25 L, se registró cero para el día anterior y ambos registros se confirmaron automáticamente. Reporte final: 130.25 L, no 145.25 L. Formulario revisado a 320 px sin desbordamiento y a 1280 px en escritorio. No se ingresaron datos de prueba en producción.


## Número de venta legible — 16/10/2026

Se sustituye la referencia técnica visible por números consecutivos por finca: V-000001, V-000002, etc. Se asignan en el servidor bajo el mismo bloqueo por finca usado por la sincronización, con restricción única finca/número. Los reintentos conservan el número; una venta pendiente no inventa un número antes de confirmarse. El UUID sigue siendo la identificación interna y la URL estable.

La migración livestock.0008 numera ventas existentes por fecha, creación y UUID, manteniendo importes y registros relacionados. Actualiza updated_at para sincronizar la numeración; el cliente realiza una descarga completa de colecciones con el nuevo cursor, conservando pendientes. Lista, búsqueda, detalle, enlaces desde acuerdos, comprobante CSV y nombre de archivo usan el número legible.

Se quitó únicamente la nota visible de la corrección del peso de NI0038 en la venta solicitada; se conserva LogEntry con los valores originales y corregidos. Se verificó el peso 401 kg y el total de venta C$72,036; no se cambiaron importes, animales, cobros ni la auditoría interna al quitar la nota.

Pruebas: numeración asignada por servidor e independiente por finca, reintentos sin nuevo número, rechazo de numeración forjada, migración de ventas existentes conservando importes, actualización de marcadores y formato pendiente/confirmado. QA de navegador con datos ficticios: búsqueda V-000001, detalle con «Número de venta», ausencia del UUID en el resumen y comprobante legible. Vista móvil a 320 px sin desbordamiento.

## Pesajes conectados y pestañas de la ficha — 16/10/2026

Los acuerdos generan pesajes iniciales y finales; las ventas generan el pesaje de salida con su fecha. La migración production.0003 conecta también los registros existentes sin alterar importes, cobros ni liquidaciones. Los identificadores son estables: reintentos y correcciones actualizan el mismo pesaje. La venta sustituye el final del acuerdo, los pesajes manuales coincidentes se conservan sin duplicar observaciones y los automáticos obsoletos se anulan mediante sincronización. Los pesos vinculados se corrigen desde su origen. Historial, último peso, curva y reportes excluyen observaciones anuladas.

La ficha muestra el origen de cada peso y enlaces para el administrador. El formulario de venta permite usar el último pesaje válido del período, muestra su fecha y pide comprobar que corresponda a la salida; no utiliza automáticamente el peso inicial del acuerdo como peso final.

General, Producción, Repro y Sanidad tienen colores distintos, iconos y selección destacada. Verificación visual en 320 px sin desbordamiento y en escritorio. QA aislada con SQLite en memoria: acuerdo inicial 345 kg y venta 401 kg aparecen en la ficha y su curva; último peso 401 kg. Botón de venta recuperó un pesaje manual de 280 kg con su fecha, sin confirmar otra venta.

Validación: 73 pruebas backend y 51 frontend correctas (124 en total), migraciones sin cambios pendientes; Svelte/TypeScript sin errores ni advertencias. Incluye idempotencia, correcciones incrementales, prioridad sobre el final del acuerdo, conservación de pesajes manuales, protección de origen, permisos de lectura y reportes sin pesos anulados. Los datos de QA no se ingresaron en producción.

## Potreros y movimientos por lote — 17/10/2026

Cada potrero admite superficie aproximada con unidad (manzanas, hectáreas o m²) y máximo de días de ocupación opcional. El catálogo muestra animales activos, días transcurridos desde el ingreso conocido más antiguo de los animales actuales y aviso al alcanzar el límite. Las asignaciones antiguas sin fecha siguen identificadas como desconocidas; no se inventan superficies ni ingresos. Se conserva la unidad ingresada, sin conversiones implícitas.

Nuevo historial y formulario en /paddocks/movements: selección por lote o individual, destino, fecha y observaciones. El lote preselecciona sus animales activos fuera del destino, permite desmarcar excepciones y conserva la pertenencia al grupo. Accesos desde Potreros, Operaciones, detalle del lote y edición del animal. Hasta 500 animales por traslado. La ubicación cambia al confirmar el servidor; offline queda pendiente de confirmación.

PaddockMovement conserva los orígenes y la revisión de ubicación por animal. Bajo el bloqueo transaccional de finca, se validan pertenencia, estado activo, lote, fecha, destino y conflictos con otro dispositivo. Todo el traslado se confirma o se rechaza. Reintentos no duplican ni vuelven a aplicar movimientos anteriores, incluso si hubo traslados posteriores. Un confirmado es inmutable: las correcciones se registran con otro traslado. Las ediciones ordinarias del animal no pueden revertir silenciosamente un cambio de potrero. Técnicos y administradores trasladan; operadores consultan. La revisión individual de pendientes mantiene la privacidad de los comprobantes financieros.

Los pendientes conflictivos se pueden revisar tras consultar el servidor y actualizar sus orígenes. Para descartarlos se vuelve a comprobar que no estén confirmados; una respuesta perdida conserva el movimiento confirmado. Sin respuesta del servidor no se descarta nada. La migración livestock.0009 agrega campos y tabla sin cambiar las ubicaciones existentes. Dexie v7 y cursor de descarga v9 incluyen movimientos conservando los pendientes anteriores.

Validación: 82 pruebas backend y 56 frontend correctas (138), migraciones sin cambios pendientes y Svelte/TypeScript sin errores ni advertencias. QA con SQLite en memoria: traslado de dos terneros del lote Norte al Sur, vendido excluido, confirmación automática e historial con ambos orígenes; destino con 2 animales y aviso a los 5 días. Edición de superficie a 6.25 mz y máximo 4 días persistió y se confirmó. Catálogo, edición y formulario de movimiento a 320 px sin desbordamiento horizontal. No se ingresaron pruebas ni traslados en producción.

## Atención sanitaria por lote — 17/10/2026

Nuevo formulario /health/bulk, accesible desde el registro sanitario y el detalle del lote. Se elige lote, fecha, tipo de atención, producto y retiro una sola vez. Selecciona todos los animales activos del grupo; permite desmarcar excepciones y registrar una dosis distinta por animal. La dosis común opcional completa únicamente los campos vacíos, conservando los ajustes individuales. Límite de 500 animales por guardado. El historial de Sanidad de cada animal ahora muestra la dosis aplicada además del producto y el retiro.

Se valida la selección completa antes de escribir, con pertenencia a finca/lote, estado activo, fecha respecto al nacimiento, producto, dosis por animal y retiro entre 0 y 3650 días. Un aviso detecta el mismo tipo/producto/fecha en eventos confirmados o pendientes; exige revisar una aplicación repetida antes de continuar. Se guardan eventos individuales mediante una sola transacción Dexie con enqueueMany, manteniendo identificadores estables y la sincronización existente por bloques. El resumen distingue registros pendientes y confirmados del propio guardado. No requiere migración de base de datos ni modifica eventos anteriores.

Verificación: 85 pruebas backend y 61 frontend correctas (146), sin migraciones pendientes; Svelte/TypeScript sin errores ni advertencias. Casos de dosis distintas, selección parcial, inactivos, validación completa, pertenencia, permisos, repetidos y pérdida de respuesta en un lote de 25 animales que atraviesa dos bloques de envío. El servidor recalcula el retiro de cada evento y rechaza atómicamente un bloque con datos inválidos.

QA con SQLite en memoria: lote de 3 activos y 1 vendido; el vendido quedó fuera. Guardado de dos animales con Producto DEMO y dosis 2 ml y 4 ml, con el tercero desmarcado. Ambos eventos se confirmaron automáticamente y las fichas mostraron sus dosis respectivas y retiro hasta 24/10/2026. Se comprobó el aviso posterior de duplicados. Dosis común de 3 ml conservó una dosis individual de 2 ml. Vista a 320 px sin desbordamiento horizontal y acceso por lote preseleccionado. No se registraron medicamentos de prueba en producción.

## Mensualidades del pasto alquilado — 17/10/2026

Los acuerdos de pasto alquilado tienen una sección Mensualidades del alquiler con registro independiente de pagos ya realizados por el propietario al responsable. Mes, fecha de pago, precio mensual por animal, selección de animales y observaciones. Selecciona los disponibles y calcula con centavos exactos cantidad × precio; sin prorrateo automático. Conserva una copia de animales, moneda, responsable e importe en cada comprobante. No modifica el JSON de condiciones ni gastos originales. Muestra importes confirmados y pendientes por separado y agrega las mensualidades al CSV con su estado.

PasturePayment, migración livestock.0010, almacena cada pago independiente. La API valida finca, administrador, modalidad, período del acuerdo, fechas, animales, precio e importe calculado por servidor. Bajo el bloqueo por finca impide repetir un animal y mes, incluidos dos registros del mismo envío. Se permite completar los animales restantes de un mes y registrar pagos atrasados dentro del período del acuerdo, incluido el mes de salida; no se incluyen salidas anteriores al mes. Moneda y modalidad quedan protegidas desde el primer pago y las fechas no pueden excluir meses pagados. Los registros confirmados son inmutables e idempotentes. Pendientes se revisan consultando el servidor; solo se descarta un pendiente tras comprobar que no está confirmado.

Los pagos producen gastos individuales derivados con identificadores estables, separados de los gastos originales. Se incluyen una sola vez en las liquidaciones del alquiler y en las ventas: los anteriores quedan en la asignación original, los posteriores se derivan aparte sin cambiar el comprobante original ni el importe de venta ni los abonos. Se actualizan marcadores de acuerdo y ventas relacionadas para la descarga incremental. Dexie v8 y cursor v10 incluyen la nueva colección. Técnicos y operadores no ven ni escriben mensualidades. La edición/cierre de un acuerdo espera la sincronización de sus pagos pendientes.

Validación: 93 pruebas backend y 66 frontend correctas (159), migraciones sin cambios pendientes; Svelte/TypeScript sin errores ni advertencias. Incluye 15 × 200.10 = 3001.50, reintentos, protección contra importes forjados, duplicados por mes/animal, pagos parciales, períodos, privacidad, atomicidad, cierre y alquiler anterior/posterior a una venta sin descuento doble ni cambios en cobros.

QA con SQLite en memoria: acuerdo de 15 vacas ficticias en curso, fecha inicial 14/10/2026, gasto original cero. Precio 200.10 mostró 3001.50; desmarcar una vaca mostró 2801.40. Se guardó la mensualidad de octubre para las 15 y se confirmó automáticamente por 3001.50, conservando el acuerdo y sus gastos originales. Al abrir otro pago de octubre, las 15 figuraron registradas y el guardado quedó deshabilitado. Vista móvil a 320 px sin desbordamiento e historial verificado en escritorio. No se registraron pagos de prueba en producción.

## Parto completo con vínculo de crías — 17/10/2026

Nuevo flujo en Operaciones → Registrar parto y crías, también desde Repro en la ficha de una hembra. Fecha, tipo de parto, una o varias crías (hasta cinco), nueva ficha o vínculo a una cría ya registrada; nacidos muertos quedan solo en el historial. Se puede usar identificación provisional TEMP y cambiar el arete después. El vínculo de una ficha existente completa madre/nacimiento compatibles conservando propietario, lote, potrero, sexo y estado, sin duplicar animales. Peso opcional al nacer integrado al historial de pesajes con enlace al parto.

Categoría materna opcional: conservar, ordeño, vaca con cría o seca. Cambio voluntario de lote y traslado de potrero de la madre con historial; propietario/lote/potrero iniciales comunes para crías nuevas. No inventa producción de leche. Historial y detalle enlazan madre, crías, pesajes y traslado; evento reproductivo y alertas usan la fecha real del parto. El antiguo selector Parto dirige al flujo completo. Registro técnico/administrador y consulta disponible para miembros de la finca.

CalvingRecord inmutable e idempotente, unicidad madre/fecha y bloqueo transaccional por finca. Se guarda todo o nada. Versión de madre, parentesco, fecha, ubicación y pertenencia de referencias validados; protección de madre/nacimiento de crías vinculadas y de cambios de categoría de fichas desactualizadas. Reutiliza un evento manual de parto de la misma madre/fecha. Dexie v9, cursor v11, revisión de pendientes consultando confirmación del servidor antes de corregir o descartar; no crea animales locales ficticios antes de confirmar. Migraciones livestock 0011 y reproduction 0002 agregan campos/tabla sin transformar ni borrar datos previos.

Validación: 103 pruebas backend y 71 frontend (174), migraciones sin cambios pendientes, Svelte/TypeScript sin errores ni advertencias. Pruebas de vínculo sin duplicado, nacimiento faltante, cría provisional, gemelos/nacidos muertos, pesos, traslado, atomicidad entre registros, permisos, referencias ajenas, versiones desactualizadas y recuperación de respuesta perdida. Compilación cliente/servidor correcta; empaquetado Vercel local limitado por EPERM de enlaces simbólicos de Windows, se verifica el empaquetado final en el despliegue de Vercel.

QA con SQLite en memoria: parto histórico de MADRE-01 vinculado a CRIA-EXISTENTE, conservó ficha/propietario, agregó peso 32.50 kg y pasó la vaca a ordeño. Parto de MADRE-02 con una cría viva provisional de 28 kg y otra nacida muerta; madre con cría, cambio a lote Maternidad y potrero de maternidad; cría viva en lote Terneros. Ambos confirmados automáticamente. Formulario y detalle a 320 px sin desbordamiento horizontal y detalle verificado a 1280 px. Ningún parto ni animal de prueba registrado en producción.

## Reapertura sin conexión desde Android — 12/11/2026

Se detectó un defecto en el arranque de la PWA: el service worker generado usaba `/` como respuesta de navegación, pero esa página no figuraba en su precaché porque todas las páginas tenían prerender deshabilitado. Trabajar con la interfaz ya abierta no comprobaba la reapertura desde el icono después de que Chrome cerrara el proceso. El síntoma comunicado desde Android es compatible con este defecto; no se inspeccionó el teléfono ni la versión desplegada.

Se genera únicamente el HTML de inicio mediante `src/routes/+page.ts`, manteniendo SSR deshabilitado y los datos personales en el dispositivo. La caché incluye ese HTML y los recursos del cliente. Se usan rutas absolutas para que el mismo HTML pueda arrancar también desde fichas y reportes con rutas anidadas. Se agrega el enlace al manifiesto de instalación. No cambian la base local, los pendientes ni la política de sesión offline de 14 días.

Verificación: 71 pruebas del cliente aprobadas; Svelte/TypeScript sin errores ni advertencias durante la revisión. `npm run check:pwa` inspecciona el service worker real generado, su ruta de navegación, el HTML de entrada, el manifiesto y los archivos necesarios, incluyendo la resolución desde rutas anidadas. Resultado final: `/` y 108 recursos precargados. El control de rutas anidadas detectó correctamente una compilación intermedia con rutas relativas y pasó tras corregirlas.

La generación de cliente, servidor, HTML prerenderizado y service worker termina correctamente. El empaquetado final de Vercel sigue fallando localmente por EPERM al crear enlaces simbólicos en Windows, incluso al repetir fuera del entorno restringido. No se desplegó esta corrección ni se modificaron datos de producción.

Pendiente de aceptación en el teléfono después del despliegue: abrir desde el icono con conexión, esperar la actualización y sincronización, activar modo avión, cerrar completamente la aplicación, volver a abrir desde el icono, consultar hato y fichas, guardar un registro y comprobar su sincronización al recuperar internet. Repetir después de reiniciar el teléfono sin red. Esta revisión de compilación no sustituye esa prueba real.

## Guardado de mensualidades con selección reactiva — 26/11/2026

El formulario entregaba `selected`, un arreglo reactivo de Svelte, a `validatePasturePayment`. Su `structuredClone` rechazaba ese proxy antes de guardar la mensualidad y mostraba un error técnico en pantalla. Se toma `$state.snapshot` de los datos del formulario antes de validarlos, igual que en ventas y acuerdos.

Se añadió una regresión que ejecuta el manejador real de envío del componente con el proxy y snapshot reales de Svelte. Falló antes de la corrección y pasó después: conserva la selección, normaliza el precio, calcula el total exacto y escribe un único pago con su entrada pendiente de sincronización. Las 72 pruebas del cliente pasaron. No se ingresaron pagos de prueba en producción.
Comprobación Svelte/TypeScript: 0 errores y 0 advertencias.

## Retiros individuales, regreso y alquiler por ciclos — 02/12/2026

Se conserva cada animal en el acuerdo original y se incorpora AgreementWithdrawal como comprobante individual, inmutable e idempotente. Registra entrega/salida, motivo, días transcurridos, origen externo y potrero de regreso; el traslado y el pesaje final se confirman en una transacción. El animal conserva propietario, lote y estado activo. Las fichas y el CSV mantienen el historial; el hato y los nuevos acuerdos excluyen a los animales ya retirados de la estadía actual. Quitar directamente un integrante existente queda bloqueado para impedir que se pierda su pertenencia histórica.

A medias: peso final y precio por kg obligatorios; liquidación individual usando las condiciones originales y los gastos específicos, más la parte estable de gastos comunes. Las pérdidas requieren confirmación. Los demás animales siguen en curso. Ventas y retiros pueden completar el mismo acuerdo; al finalizar todos, el acuerdo suma sus liquidaciones sin duplicar gastos. Los saldos calculados no ejecutan pagos entre las partes.

Alquiler: ciclos desde el aniversario de la entrega al mismo día del mes siguiente; días 29/30/31 se ajustan al fin del mes sin desplazar el ancla original. Se pagan al cumplir el ciclo. El retiro muestra primero todos los ciclos, lo ya pagado, los meses vencidos pendientes y la fracción final: mensualidad dividida entre 30 por días transcurridos. Ejemplo: entrada 10/10, salida 15/11, tarifa 300; total 350. Si el ciclo completo ya se pagó, quedan 50; si no hay pagos, quedan 350. Un retiro exactamente en el aniversario no agrega un día adicional.

Por confirmación del usuario, los pagos anteriores identificados por mes corresponden al ciclo que comienza en ese mes, usando el día de entrega. Se conservan sus importes, fechas reales y registros; la migración no reescribe pagos históricos. La fecha de entrega queda protegida tras el primer pago. Los pagos atrasados del animal retirado siguen disponibles; el pago de la fracción final usa la tarifa confirmada en el retiro y no admite cobros duplicados del mismo ciclo. Los importes pagados superiores al cálculo se muestran para revisión sin registrar reembolsos automáticos. Los ciclos pendientes usan la tarifa introducida al retirar y los ciclos ya pagados conservan la registrada en su pago.

La nueva operación se guarda offline como pendiente; no simula el cambio de ubicación ni la liquidación confirmada antes de la respuesta del servidor. Permite revisar y recuperar confirmaciones perdidas. Se verifican finca, rol administrador, versiones, fechas, pertenencia, destino y duplicados bajo el bloqueo por finca. Dexie v10, cursor v12; el cliente conserva pendientes si el servidor todavía no admite la funcionalidad. Migración livestock.0012: tabla de retiros y fecha de inicio de ciclo opcional en mensualidades; no elimina ni transforma registros anteriores.

Validación: 116 pruebas backend y 78 frontend aprobadas, incluyendo deuda previa, descuento de pagos, pagos posteriores al retiro, aniversarios y fin de mes, conservación de pesos, retiros y ventas parciales, centavos, pérdidas, reintentos, permisos, atomicidad y recuperación de respuesta perdida. Svelte/TypeScript sin diagnósticos; migraciones sin cambios por generar; precaché con la página de entrada y 108 recursos. La compilación genera cliente, servidor y service worker; el empaquetado local de Vercel sigue limitado por enlaces simbólicos de Windows. El navegador automatizado no estaba disponible, por lo que no se realizó QA visual interactiva. Las pruebas utilizaron SQLite en memoria y datos ficticios; no se registraron retiros ni pagos de prueba en producción.

## Lista de animales y confirmación conjunta del retiro — 02/12/2026

Se reemplaza el formulario de un solo animal por una lista: buscar/elegir, agregar uno o todos los disponibles, quitar integrantes antes de guardar y revisar cada cuenta. Fecha, potrero, motivo y observaciones se completan una vez para el grupo. Cada animal conserva mensualidad o peso/precio individuales. Se muestra un resumen conjunto y el detalle de ciclos y pagos queda desplegable por animal. El botón flotante de registro se oculta mientras está abierta la lista para que no tape la confirmación.

Una sola confirmación guarda la lista completa de forma atómica en IndexedDB. La sincronización mantiene unidos sus animales incluso cuando superan los 20 registros de un envío ordinario. El servidor exige lista completa, datos comunes consistentes, integrantes sin duplicados y UUID estables. Retiros, cuentas y un único traslado del grupo se confirman en una transacción: un error rechaza todo. Reintentos conservan el mismo traslado y no duplican liquidaciones. La revisión de pendientes recupera el comprobante del grupo completo; permite corregir o descartar una lista aún no confirmada sin dejar integrantes antiguos en la cola. Una respuesta incompleta conserva todos los pendientes.

Migración livestock.0013: identificador y tamaño de la confirmación en los retiros, con valor predeterminado en base de datos para permitir que la versión anterior siga registrando retiros individuales durante el despliegue. Los registros anteriores se mantienen individuales y conservan sus importes e historial. El servidor anuncia compatibilidad para impedir envíos agrupados antes de su actualización.

Validación: 119 pruebas backend y 82 frontend aprobadas. Incluye lista de 25 animales enviada sin dividir, un traslado, reintentos, rechazo de un integrante con rollback completo, revisión del grupo, sustitución de listas pendientes y conservación de todos los registros ante confirmación parcial. Svelte/TypeScript sin errores ni advertencias en la revisión del formulario. Pruebas con SQLite temporal en memoria y datos ficticios, sin retiros ni pagos de prueba en producción.
