# Presupuestos en Borrador con una línea Ejecutada: no hace falta tocarlos

## Corrección

El procedimiento de cuatro pasos que se publicó antes para estos presupuestos
no hay que aplicarlo, y si ya empezaste a hacerlo, pará donde estás y avisá. Estos presupuestos no tienen el
problema que ese procedimiento suponía.

## Cómo reconocer uno de estos registros

Es un presupuesto en estado **Borrador** que tiene una línea en estado **Ejecutado**. Si ves esa
combinación, no hace falta arreglar nada.

## Qué cambió

Desde esta versión, borrar una cita ya no hace desaparecer el cobro del trabajo que se hizo en ella.
Un trabajo marcado como Ejecutado sigue cobrándose en la cuenta del paciente aunque la cita se
borre. La combinación Borrador más Ejecutado tampoco necesita ninguna acción tuya: el trabajo se
cobra igual.

Al borrar una cita, el sistema te avisa si en ella hay trabajos realizados y te los lista, para que
sepas que van a seguir cobrándose.

## Lo que se midió

Revisé los 48 registros con esa combinación. Esto es lo medido, no una suposición:

- 41 ya estaban cobrados: el trabajo figura asociado a una cita y se cobra, o la cita ya lleva su
  propio importe. En esos casos no faltaba ningún cargo.
- 7 tenían la línea asociada solo a una cita cancelada o dada de baja. En esos el trabajo faltante
  tenía una sola causa: la cita donde se hizo el trabajo había sido borrada, y al borrarse se
  llevaba el cobro. Esa causa quedó corregida en esta versión, como cuento arriba.

## Qué hacer

Si ves uno de estos registros, no cambies nada. Si algo no te cierra en la cuenta de un paciente,
avisame con el nombre de la ficha y lo miro yo.

## Lo que no hay que hacer

- **No pases el presupuesto de Borrador a Aprobado.**
- **No canceles el presupuesto.** Cancelarlo no genera ningún cobro y saca el trabajo de la cuenta
  del paciente.
- **No borres ni vuelvas a cargar el presupuesto.** Borrar y reingresar no arregla nada y puede
  sacar cobros que ya estaban bien: al borrar el presupuesto se liberan las entregas reservadas y
  se pierden los cargos de las líneas que sí estaban asociadas a una cita.
- **No cambies una línea Ejecutada a Pendiente, salvo que la hayas marcado Ejecutada por error.** En
  ese caso sí corresponde: el sistema te deja pasarla a Pendiente, y al hacerlo se quita el cobro
  de ese trabajo. Una línea Ejecutada no se puede cancelar.
- **No borres una cita con trabajo realizado para volver a cargarla.** El trabajo se cobraría dos
  veces. Si hay que cambiar el día, la hora o el costo, usá **Editar**.

## Lo que queda abierto

Nada de esto queda abierto. No hay citas para restaurar ni listas que esperar: el cobro volvió solo.
