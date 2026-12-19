# Conexión de TENAX Indoor con Strava y Garmin

TENAX tiene **un solo puente** (un Cloudflare Worker gratuito) para todos sus usuarios. Lo monta el dueño de la app **una vez**.
Después, cada usuario solo pulsa **Conectar con Strava**, entra con su cuenta y acepta. No crea claves, apps ni cuentas nuevas, y no paga nada.

## Lo que hace el dueño de la app (una sola vez, unos 15 minutos)

### 1. App de TENAX en Strava
Strava exige que la cuenta que crea la app tenga suscripción de pago (es su regla desde junio de 2026; los usuarios no la necesitan).
1. Entra en https://www.strava.com/settings/api con tu cuenta.
2. Rellena:
   - Nombre de la aplicación: `TENAX Indoor`
   - Categoría: `Training`
   - Sitio web: `https://blackbirdgamer.github.io/rodillo3d/`
   - **Dominio de devolución de llamada de autorización**: `blackbirdgamer.github.io`
   - Sube el logo de TENAX como icono.
3. Guarda. Apunta el **ID de cliente** y el **Secreto de cliente** (el secreto no lo pegues en ningún chat).
4. En esa misma página, sube la capacidad de 1 a **10 deportistas** (es automático, sin revisión).
5. Cuando quieras abrir la app a más de 10 personas, pide la **revisión** de Strava desde esa página. Con ella se llega hasta 9.999 usuarios. Strava no da plazos.

### 2. Puente en Cloudflare (con un botón)
El puente hace dos cosas: la conexión con Strava y **TENAX Live** (los directos para espectadores). Usa un *Durable Object*, que en el plan gratuito solo se crea bien con este botón:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/BlackbirdGamer/rodillo3d/tree/main/worker)

1. Pulsa el botón. Si no tienes cuenta de Cloudflare, créala gratis (no pide tarjeta).
2. Deja el nombre `tenax` y pulsa **Crear y desplegar**. Cloudflare copia la carpeta `worker` a un repositorio tuyo en GitHub y monta el Worker solo.
3. Copia la dirección del Worker (algo como `https://tenax.TU-USUARIO.workers.dev`) y pásasela a Claude. **No es secreta**: va dentro de la app (`js/connect.js`, `TENAX_BRIDGE`) y desde ese momento funcionan los directos para todo el mundo.
4. Cuando tengas la app de Strava (paso 1): en el Worker, **Configuración › Variables y secretos**, añade como tipo **Secreto**:

   | Nombre | Valor |
   |---|---|
   | `STRAVA_CLIENT_ID` | el ID de cliente del paso 1 |
   | `STRAVA_CLIENT_SECRET` | el secreto de cliente del paso 1 |

Los directos no necesitan ningún secreto: funcionan aunque aún no hayas hecho lo de Strava.

**Coste:** cero. En el plan gratuito caben unas 25 horas de directo al día sumando a todos los ciclistas, con espectadores ilimitados dentro de lo razonable (a cada directo se envía un dato por segundo, nunca vídeo). Si algún día se queda corto, el plan de pago de Workers cuesta 5 $/mes.

### 3. Garmin (solicitud)
Garmin no deja a ninguna app subir actividades a Garmin Connect. Para **leer** las salidas de cada usuario con un botón hay que pedir el acceso **Starter** (gratis hasta unos 1.000 usuarios) en
https://developerportal.garmin.com/developer-programs/connect-developer-api
Mientras Garmin no lo apruebe, los usuarios llevan sus sesiones a Garmin con el botón **Subir a Garmin Connect** (descarga el FIT y abre la página de importar de Garmin).

## Opcional: tu propia cuenta de Garmin (solo para ti)
Con la clave personal de Garmin puedes traer tus salidas, FC y VO2 máx a tu TENAX. Esa clave lee solo tu cuenta; no sirve para otros usuarios.
1. Crea la clave en https://connect.garmin.com/app/settings/personalApiToken (elige 1 año). Solo se muestra una vez.
2. Añade en el Worker los secretos `GARMIN_API_KEY` (la clave) y `APP_KEY` (una contraseña larga que inventes).
3. En TENAX: **Configuración › Conexiones › Avanzado**, escribe tu `APP_KEY` y pulsa **Probar conexión**. En *Datos personales* aparecerá **Traer salidas de Garmin**.

## TENAX Live (directos)
- Cada usuario lo activa en **Configuración › Directos** (viene desactivado). Desde ahí copia o comparte el enlace de su canal.
- Al pulsar *Empezar* en una ruta se emite solo; al terminar la sesión se corta.
- La web de los espectadores es `https://blackbirdgamer.github.io/rodillo3d/directo/`: lista quién entrena ahora y, al tocar uno, muestra su ciclista en un mapa 3D (satélite + relieve) con potencia, pulso, velocidad, cadencia, pendiente, tiempo y perfil. Con `?c=demo` se ve una demostración.
- Opción **Zona privada** (activada por defecto): los primeros y últimos 400 m de la ruta no se ven.
- **En exterior** (desde v0.9.41): Configuración › Directos › *Emitir una salida en exterior*. Usa el GPS del móvil (pantalla encendida) y, en Android, el pulso del reloj por Bluetooth. En el canal aparece con la etiqueta *EXTERIOR* (el rodillo, *TENAX INDOOR*) y el recorrido se va dibujando. Con zona privada no se envía la posición a menos de 400 m del punto de salida.
- **GPS, relojes y apps de seguimiento** (desde v0.9.46): Configuración › Directos › *Crear mi enlace para GPS y relojes*. El enlace `/live/push/<canal>/<clave>` acepta posiciones de Traccar Client (JSON), OsmAnd y GPSLogger (parámetros `lat`, `lon`, `altitude`) y del campo de datos de Garmin (carpeta `garmin/tenax-live`). Sin posiciones 20 s = «en pausa»; 5 min = fin de la salida.
- Relojes y Edge de Garmin: Garmin no da a otras apps el LiveTrack; por eso TENAX tiene su propio campo de datos Connect IQ (`garmin/tenax-live`, tiempo real con Connect IQ 5 o superior).

## Modo online por ruta

Quien activa «Rodar online» en la app y sale a una ruta ve a los que están pedaleando en ella en ese momento. No hay nada que montar: va en la misma sala que TENAX Live (`online.js`, dentro de `LiveLobby`), sin secretos ni almacenes nuevos.

- `/online/ws`: cada ciclista manda cada 2 s por dónde va (metros de la ruta, velocidad, vatios, cadencia) y recibe a los de su ruta. Hasta 50 por grupo y 400 en total.
- Tipo de rodillo: cada dato puede llevar `sim:1` (sin rodillo inteligente: potencia estimada) y `mech:1` (rodillo mecánico con sensor de velocidad). El puente los reenvía como banderas del `snap`: 8 = sin rodillo, 16 = mecánico; `mech` siempre sale con el 8 puesto, así una app que no conozca el 16 lo ve «sin rodillo» como hasta ahora.
- `/online/rooms`: cuánta gente hay en cada ruta y las salidas en grupo programadas (se responde de memoria durante 15 s).
- `/online/meet`, `/online/meet/join`, `/online/meet/del`: salidas en grupo (quedar a una hora en una ruta).
- No se guarda ninguna posición ni ningún trazado. En disco solo quedan las salidas en grupo, hasta 2 h después de su hora.
- Trampas: quien salta por la ruta, da vatios por kilo que no da nadie (5 s, 1, 5 y 20 min) o pone un peso fuera de 40-150 kg sale «sin validar» (no se le expulsa).
- Coste: cada dato que llega cuenta 1/20 de petición. Con el plan gratuito caben unas 1.100 horas de ciclista al día sumando a todos (compartidas con TENAX Live).

## Cuentas TENAX (datos en todos los aparatos)
Desde v0.9.69 cada usuario puede crear una cuenta gratis para tener sus entrenos, rutas, datos personales, ajustes, tienda y logros en el PC, el iPad y el móvil.
- Se entra **con Google** o con **usuario y contraseña** (sin correo; al crearla se da un código de recuperación). Otro aparato puede entrar con un **código de 8 letras** pedido desde uno con la sesión abierta.
- El puente guarda los datos en un Durable Object por usuario (`UserVault`, ver `cuentas.js`); los códigos van en `PairRoom`. Hasta 200 MB por usuario; el plan gratis de Cloudflare tiene 5 GB en total.
- No se suben los tokens de Strava ni la clave de dueño (`workerKey`).
- **Lo que hace el dueño una vez:** crear en Google Cloud un ID de cliente web (Google Auth Platform › Clientes, orígenes `https://blackbirdgamer.github.io`, `http://localhost:8642`, `http://127.0.0.1:8642`) y poner ese ID en `GOOGLE_CLIENT_ID` de `wrangler.toml` (no es secreto). Sin él, solo funcionan usuario y contraseña.
- Política de privacidad: https://blackbirdgamer.github.io/tenax-indoor/privacidad.html
