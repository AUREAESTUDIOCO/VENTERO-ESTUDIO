// aprobacion.ts — Aprobación del cliente por enlace + código de 6 dígitos + firma dibujada.
// Se monta desde index.ts con registrarAprobacion(app, {...}). No modifica rutas existentes.
//
// Datos en KV:
//   aprob:<token>                    → registro de la aprobación (el código se guarda solo como hash)
//   aprob-proy:<empresa>:<proyecto>  → token vigente de ese proyecto
// Archivos en el bucket privado "aprobaciones": <empresa>/<proyecto>/<token>/<archivo>
//
// Estados del registro: pendiente → firmada | cambios | revocada (o vencida por fecha).

// Mientras el proyecto esté en uno de estos estados, la escena no se puede guardar, borrar ni limpiar.
export const ESTADOS_BLOQUEAN_ESCENA = ["por_aprobar", "aprobado", "produccion", "instalacion", "entregado", "cancelado"];
// Desde estos estados se puede enviar el paquete a aprobación.
const ESTADOS_PARA_ENVIAR = ["cotizado", "por_aprobar"];

const BUCKET_APROB = "aprobaciones";
const MAX_INTENTOS = 5;
const MINUTOS_BLOQUEO = 10;   // tras MAX_INTENTOS fallos, espera este tiempo y vuelve a intentar
const DIAS_DEFECTO = 7;
const DIAS_MAX = 30;
const MAX_ARCHIVOS = 40;
const TAM_MAX_MB = 50;
const MIME_OK = ["application/pdf", "image/png", "image/jpeg", "application/json"];
const MAX_FIRMA_CHARS = 400000;
const ID_PROY = /^[a-zA-Z0-9-]{1,64}$/;
const TOKEN_OK = /^[a-f0-9]{48}$/;

type Deps = {
  prefix: string;
  ESCRIBE: string[];
  ctx: (c: any, roles?: string[]) => Promise<any>;
  admin: () => any;
  verificarProyecto: (auth: any, projectId: string) => Promise<any>;
  kv: any;
};

const MOTIVO_ESTADO: Record<string, string> = {
  firmada: "Este documento ya fue aprobado y firmado.",
  cambios: "Ya se envió una solicitud de cambios. El estudio preparará una nueva versión.",
  revocada: "El estudio retiró este enlace. Pide uno nuevo.",
};

const hexAleatorio = (bytes: number) =>
  [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

const codigoAleatorio = () =>
  String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");

async function sha256Hex(texto: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(texto));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const hashCodigo = (token: string, codigo: string) => sha256Hex(`${token}:${codigo}`);

const nombreSeguro = (n: unknown) =>
  String(n ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 120) || "archivo";

// Bucket propio: el helper crearBucket de index.ts solo admite JSON, aquí hacen falta PDF e imágenes.
async function asegurarBucket(d: Deps) {
  const s = d.admin();
  const { data } = await s.storage.getBucket(BUCKET_APROB);
  if (!data) {
    const { error } = await s.storage.createBucket(BUCKET_APROB, {
      public: false, fileSizeLimit: TAM_MAX_MB * 1024 * 1024, allowedMimeTypes: MIME_OK,
    });
    if (error && !/already exists/i.test(error.message)) throw error;
  }
}

// Valida token + código. Cuenta intentos fallidos. Devuelve { rec } o { res } con la respuesta de error.
async function accederCon(d: Deps, c: any, token: string, codigo: string) {
  if (!TOKEN_OK.test(token)) return { res: c.json({ error: "Enlace no válido" }, 404) };
  const rec = await d.kv.get(`aprob:${token}`);
  if (!rec) return { res: c.json({ error: "Enlace no válido" }, 404) };
  if (rec.estado !== "pendiente") {
    return { res: c.json({ error: MOTIVO_ESTADO[rec.estado] || "Este enlace ya no está disponible.", code: rec.estado }, 410) };
  }
  if (Date.parse(rec.expira) < Date.now()) {
    return { res: c.json({ error: "El enlace venció. Pide al estudio uno nuevo.", code: "vencida" }, 410) };
  }
  const ahora = Date.now();
  if (rec.bloqueadoHasta && Date.parse(rec.bloqueadoHasta) > ahora) {
    const min = Math.ceil((Date.parse(rec.bloqueadoHasta) - ahora) / 60000);
    return { res: c.json({ error: `Demasiados intentos. Espera ${min} minuto(s) y vuelve a intentarlo.`, code: "bloqueada", esperaMin: min }, 423) };
  }
  if (rec.bloqueadoHasta) { rec.bloqueadoHasta = null; rec.intentos = 0; }   // el bloqueo ya venció: se reinicia solo
  if (!/^\d{6}$/.test(codigo)) return { res: c.json({ error: "El código tiene 6 dígitos.", code: "formato" }, 400) };
  if ((await hashCodigo(token, codigo)) !== rec.codigoHash) {
    rec.intentos = (rec.intentos || 0) + 1;
    if (rec.intentos >= MAX_INTENTOS) {
      rec.bloqueadoHasta = new Date(ahora + MINUTOS_BLOQUEO * 60000).toISOString();
      await d.kv.set(`aprob:${token}`, rec);
      return { res: c.json({ error: `Demasiados intentos. Espera ${MINUTOS_BLOQUEO} minutos y vuelve a intentarlo.`, code: "bloqueada", esperaMin: MINUTOS_BLOQUEO }, 423) };
    }
    await d.kv.set(`aprob:${token}`, rec);
    return { res: c.json({ error: "Código incorrecto", code: "codigo",
      intentosRestantes: MAX_INTENTOS - rec.intentos }, 401) };
  }
  if (rec.intentos) { rec.intentos = 0; await d.kv.set(`aprob:${token}`, rec); }
  return { rec };
}

// Enlaces de descarga temporales (1 hora) para el paquete.
async function enlacesDescarga(d: Deps, rec: any) {
  const { data, error } = await d.admin().storage.from(BUCKET_APROB)
    .createSignedUrls(rec.archivos.map((a: any) => a.path), 3600);
  if (error) throw error;
  const url = new Map((data || []).map((r: any) => [r.path, r.signedUrl]));
  return rec.archivos.map((a: any) => ({ nombre: a.nombre, tipo: a.tipo, url: url.get(a.path) || null }));
}

// Resumen para el equipo. No incluye el código ni su hash.
function resumen(rec: any) {
  return {
    token: rec.token,
    estado: rec.estado,
    creada: rec.creada,
    creadaPor: rec.creadaPor,
    expira: rec.expira,
    intentos: rec.intentos || 0,
    archivos: rec.archivos.map((a: any) => a.nombre),
    firma: rec.firma ? { nombre: rec.firma.nombre, documento: rec.firma.documento, fecha: rec.firma.fecha } : null,
    cambios: rec.cambios || null,
    motivo: rec.motivo || null,
  };
}

export function registrarAprobacion(app: any, d: Deps) {
  const P = d.prefix;

  // ===== EQUIPO: crear aprobación (devuelve el código UNA sola vez) =====
  app.post(`${P}/aprobaciones`, async (c: any) => {
    try {
      const x = await d.ctx(c, d.ESCRIBE); if (x.res) return x.res;
      const { auth, empresaId } = x;
      const body = await c.req.json();
      const projectId = String(body?.projectId || "");
      const archivos = Array.isArray(body?.archivos) ? body.archivos : [];
      const dias = Math.min(DIAS_MAX, Math.max(1, Math.floor(Number(body?.diasVigencia) || DIAS_DEFECTO)));
      if (!ID_PROY.test(projectId) || !archivos.length || archivos.length > MAX_ARCHIVOS) {
        return c.json({ error: "Datos de aprobación incompletos" }, 400);
      }
      if (!(await d.verificarProyecto(auth, projectId))) return c.json({ error: "No tienes acceso a este proyecto" }, 403);
      const { data: proy, error: eP } = await auth.client.from("proyectos").select("estado").eq("id", projectId).maybeSingle();
      if (eP || !proy) return c.json({ error: "No tienes acceso a este proyecto" }, 403);
      if (!ESTADOS_PARA_ENVIAR.includes(proy.estado)) {
        return c.json({ error: `El proyecto está en «${proy.estado}». Solo se puede enviar a aprobación desde «cotizado».`, code: "estado" }, 409);
      }

      // Validar todos los archivos antes de crear nada.
      const vistos = new Set<string>();
      const lista: { nombre: string; tipo: string }[] = [];
      for (const a of archivos) {
        const nombre = nombreSeguro(a?.nombre);
        const tipo = String(a?.tipo || "");
        if (!MIME_OK.includes(tipo)) return c.json({ error: `Tipo de archivo no permitido: ${tipo || "(vacío)"}` }, 400);
        if (vistos.has(nombre)) return c.json({ error: `Nombre de archivo repetido: ${nombre}` }, 400);
        vistos.add(nombre);
        lista.push({ nombre, tipo });
      }

      await asegurarBucket(d);
      const token = hexAleatorio(24);
      const codigo = codigoAleatorio();
      const expira = new Date(Date.now() + dias * 86400000).toISOString();
      const s = d.admin();
      const subidas: any[] = [];
      for (const a of lista) {
        const path = `${empresaId}/${projectId}/${token}/${a.nombre}`;
        const { data, error } = await s.storage.from(BUCKET_APROB).createSignedUploadUrl(path);
        if (error) throw error;
        subidas.push({ ...a, path, url: data.signedUrl });
      }

      // Primero el estado del proyecto: si falla, no queda un enlace activo sin estado.
      const { error: eUp } = await auth.client.from("proyectos").update({ estado: "por_aprobar" }).eq("id", projectId);
      if (eUp) throw eUp;

      // Un envío nuevo reemplaza al anterior pendiente.
      const anterior = await d.kv.get(`aprob-proy:${empresaId}:${projectId}`);
      if (anterior) {
        const viejo = await d.kv.get(`aprob:${anterior}`);
        if (viejo?.estado === "pendiente") {
          viejo.estado = "revocada";
          viejo.motivo = "reemplazada por un envío nuevo";
          await d.kv.set(`aprob:${anterior}`, viejo);
        }
      }

      await d.kv.set(`aprob:${token}`, {
        token, empresaId, projectId,
        codigoHash: await hashCodigo(token, codigo),
        estado: "pendiente",
        creada: new Date().toISOString(),
        creadaPor: auth.user.email || auth.user.id,
        expira,
        intentos: 0,
        archivos: subidas.map(({ nombre, tipo, path }) => ({ nombre, tipo, path })),
        firma: null,
        cambios: null,
      });
      await d.kv.set(`aprob-proy:${empresaId}:${projectId}`, token);

      return c.json({ token, codigo, expira, archivos: subidas.map(({ nombre, tipo, url }) => ({ nombre, tipo, url })) });
    } catch (error) {
      console.error("aprobaciones/crear", error);
      return c.json({ error: error instanceof Error ? error.message : "No se pudo crear la aprobación" }, 500);
    }
  });

  // ===== EQUIPO: estado de la aprobación vigente de un proyecto =====
  app.get(`${P}/aprobaciones/:projectId`, async (c: any) => {
    try {
      const x = await d.ctx(c); if (x.res) return x.res;
      const projectId = c.req.param("projectId");
      if (!ID_PROY.test(projectId) || !(await d.verificarProyecto(x.auth, projectId))) {
        return c.json({ error: "No tienes acceso a este proyecto" }, 403);
      }
      const token = await d.kv.get(`aprob-proy:${x.empresaId}:${projectId}`);
      const rec = token ? await d.kv.get(`aprob:${token}`) : null;
      return c.json({ aprobacion: rec ? resumen(rec) : null });
    } catch (error) {
      console.error("aprobaciones/estado", error);
      return c.json({ error: "No se pudo consultar la aprobación" }, 500);
    }
  });

  // ===== EQUIPO: revocar el enlace pendiente y devolver el proyecto a «cotizado» =====
  app.post(`${P}/aprobaciones/revocar`, async (c: any) => {
    try {
      const x = await d.ctx(c, d.ESCRIBE); if (x.res) return x.res;
      const projectId = String((await c.req.json())?.projectId || "");
      if (!ID_PROY.test(projectId) || !(await d.verificarProyecto(x.auth, projectId))) {
        return c.json({ error: "No tienes acceso a este proyecto" }, 403);
      }
      const token = await d.kv.get(`aprob-proy:${x.empresaId}:${projectId}`);
      const rec = token ? await d.kv.get(`aprob:${token}`) : null;
      if (!rec || rec.estado !== "pendiente") return c.json({ error: "No hay una aprobación pendiente para revocar" }, 409);
      const { error } = await x.auth.client.from("proyectos").update({ estado: "cotizado" })
        .eq("id", projectId).eq("estado", "por_aprobar");
      if (error) throw error;
      rec.estado = "revocada";
      rec.motivo = "revocada por el estudio";
      await d.kv.set(`aprob:${token}`, rec);
      await d.kv.del(`aprob-proy:${x.empresaId}:${projectId}`);
      return c.json({ ok: true });
    } catch (error) {
      console.error("aprobaciones/revocar", error);
      return c.json({ error: "No se pudo revocar la aprobación" }, 500);
    }
  });

  // ===== CLIENTE (sin sesión): entrar con enlace + código y obtener el paquete =====
  app.post(`${P}/aprobacion/acceso`, async (c: any) => {
    try {
      const b = await c.req.json();
      const r = await accederCon(d, c, String(b?.token || ""), String(b?.codigo || ""));
      if (r.res) return r.res;
      return c.json({ estado: r.rec.estado, expira: r.rec.expira, archivos: await enlacesDescarga(d, r.rec) });
    } catch (error) {
      console.error("aprobacion/acceso", error);
      return c.json({ error: "No se pudo abrir el paquete" }, 500);
    }
  });

  // ===== CLIENTE: firmar y aprobar. El proyecto pasa a «aprobado» y la escena queda bloqueada. =====
  app.post(`${P}/aprobacion/firmar`, async (c: any) => {
    try {
      const b = await c.req.json();
      const token = String(b?.token || "");
      const codigo = String(b?.codigo || "");
      const nombre = String(b?.nombre || "").trim().slice(0, 120);
      const documento = String(b?.documento || "").trim();
      const firma = String(b?.firma || "");
      if (b?.acepta !== true) return c.json({ error: "Debes aceptar la aprobación del paquete." }, 400);
      if (nombre.length < 3) return c.json({ error: "Escribe tu nombre completo." }, 400);
      if (!/^[A-Za-z0-9.\- ]{5,20}$/.test(documento)) return c.json({ error: "Escribe tu número de documento." }, 400);
      const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(firma);
      if (!m || firma.length > MAX_FIRMA_CHARS) return c.json({ error: "La firma no es válida. Vuelve a firmar." }, 400);

      const r = await accederCon(d, c, token, codigo);
      if (r.res) return r.res;
      const rec = r.rec;

      const bytes = Uint8Array.from(atob(m[1]), (ch) => ch.charCodeAt(0));
      const firmaPath = `${rec.empresaId}/${rec.projectId}/${rec.token}/firma.png`;
      const s = d.admin();
      const { error: eF } = await s.storage.from(BUCKET_APROB).upload(firmaPath, bytes, { contentType: "image/png", upsert: true });
      if (eF) throw eF;

      // Proyecto primero. Si cambió de estado mientras tanto, no se aprueba.
      const { data: act, error: eP } = await s.from("proyectos").update({ estado: "aprobado" })
        .eq("id", rec.projectId).eq("estado", "por_aprobar").select("id");
      if (eP) throw eP;
      if (!act?.length) return c.json({ error: "El proyecto cambió de estado. Pide al estudio un nuevo enlace.", code: "estado" }, 409);

      rec.estado = "firmada";
      rec.firma = {
        nombre, documento,
        fecha: new Date().toISOString(),
        ip: c.req.header("x-forwarded-for") || c.req.header("cf-connecting-ip") || null,
        agente: (c.req.header("user-agent") || "").slice(0, 300) || null,
        firmaPath,
      };
      await d.kv.set(`aprob:${token}`, rec);
      return c.json({ ok: true, estado: "aprobado" });
    } catch (error) {
      console.error("aprobacion/firmar", error);
      return c.json({ error: "No se pudo registrar la firma. Intenta de nuevo." }, 500);
    }
  });

  // ===== CLIENTE: pedir cambios. El proyecto vuelve a «cotizado» y la escena se puede editar. =====
  app.post(`${P}/aprobacion/cambios`, async (c: any) => {
    try {
      const b = await c.req.json();
      const comentario = String(b?.comentario || "").trim().slice(0, 1000);
      if (comentario.length < 3) return c.json({ error: "Describe los cambios que necesitas." }, 400);
      const r = await accederCon(d, c, String(b?.token || ""), String(b?.codigo || ""));
      if (r.res) return r.res;
      const rec = r.rec;
      const { error } = await d.admin().from("proyectos").update({ estado: "cotizado" })
        .eq("id", rec.projectId).eq("estado", "por_aprobar");
      if (error) throw error;
      rec.estado = "cambios";
      rec.cambios = { comentario, fecha: new Date().toISOString() };
      await d.kv.set(`aprob:${b.token}`, rec);
      return c.json({ ok: true });
    } catch (error) {
      console.error("aprobacion/cambios", error);
      return c.json({ error: "No se pudo enviar la solicitud de cambios" }, 500);
    }
  });
}
