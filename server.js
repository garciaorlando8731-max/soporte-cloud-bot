const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();

const MAX_MESSAGE_LENGTH = 2000;
const MIN_INTERVAL_MS = 600;
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_HISTORY = 30;
const EXTERNAL_API_TIMEOUT_MS = 8000;

// Almacén en memoria aislado por sesión
const sessions = new Map();

app.use(express.json({ limit: '50kb' }));

// Servir archivos estáticos desde public/ y respaldo en raíz
const publicDir = path.join(__dirname, 'public');
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
}
app.use(express.static(__dirname));

// Limpieza periódica de sesiones inactivas para cuidar la RAM en Render
setInterval(() => {
  const now = Date.now();
  for (const [id, session] of sessions.entries()) {
    if (now - (session.lastActive || 0) > SESSION_TTL_MS) {
      sessions.delete(id);
    }
  }
}, 10 * 60 * 1000);

function getOrCreateSession(rawSessionId) {
  let id =
    typeof rawSessionId === 'string' && rawSessionId.trim()
      ? rawSessionId.trim().slice(0, 80)
      : null;

  if (!id || !sessions.has(id)) {
    id = crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    sessions.set(id, {
      id,
      createdAt: Date.now(),
      lastActive: Date.now(),
      lastMessageAt: 0,
      lastCategory: null,
      history: []
    });
  }

  const session = sessions.get(id);
  session.lastActive = Date.now();
  return session;
}

// Detección simple de idioma (Inglés vs Español)
function isEnglishMessage(text) {
  const normalized = text.toLowerCase();
  const englishHits = (
    normalized.match(
      /\b(hello|hi|hey|help|please|thanks|thank you|school|platform|password|login|error|course|enroll|enrollment|upload|file|teacher|parent|tuition|payment|network|wifi|down|loading|not working|cannot|can't|where|location|department)\b/g
    ) || []
  ).length;
  const spanishHits = (
    normalized.match(
      /\b(hola|ayuda|por favor|gracias|plataforma|escolar|contrasena|contraseña|iniciar|sesion|curso|inscribir|subir|archivo|maestro|profesor|papa|papá|colegiatura|pago|red|caida|no carga|donde|ubicacion)\b/g
    ) || []
  ).length;

  return englishHits > 0 && englishHits >= spanishHits;
}

// Excepción permitida: ubicación del departamento de TI / Sistemas
function isItLocationQuestion(text) {
  const normalized = text.toLowerCase();
  const mentionsIt =
    /\b(sistemas|ti|tecnologias de la informacion|tecnologias de informacion|soporte tecnico|computo|centro de computo|it|dep|tech support|information technology)\b/.test(
      normalized
    );
  const asksLocation =
    /\b(donde|ubicacion|ubica|queda|esta|estan|edificio|salon|laboratorio|oficina|como llego|ruta|where|location|located|building|office|find)\b/.test(
      normalized
    );
  return mentionsIt && asksLocation;
}

// Restricción de dominio: matemáticas y geografía (salvo ubicación de IT)
function isOutOfDomain(text) {
  if (isItLocationQuestion(text)) return false;

  const normalized = text.toLowerCase();

  const hasTechnicalContext =
    /\b(error|500|502|503|504|401|403|404|plataforma|platform|servidor|server|login|sesion|red|wifi|dns|curso|course|archivo|file)\b/.test(
      normalized
    );
  if (hasTechnicalContext) return false;

  const hasMathKeywords =
    /\b(cuanto es|cuanto da|suma|resta|multiplica|multiplicacion|divide|division|porcentaje|raiz cuadrada|ecuacion|algebra|calcula|calcular|fraccion|potencia|calculate|equation|square root)\b/.test(
      normalized
    );
  const hasMathExpression =
    /(?:^|\s)-?\d+(?:\.\d+)?\s*[\+\-\*\/x×÷=]\s*-?\d+(?:\.\d+)?(?:\s|$)/.test(
      normalized
    );

  const hasGeoKeywords =
    /\b(capital de|capital of|continente|continent|oceano|ocean|pais|paises|country|countries|frontera|border|latitud|longitud|geografia|geography|rio mas largo|montana|cordillera|poblacion de|mapa)\b/.test(
      normalized
    );

  return hasMathKeywords || hasMathExpression || hasGeoKeywords;
}

function classifyByRules(message, session, meta = {}) {
  const m = message.toLowerCase().trim();
  const isEn = isEnglishMessage(message);

  // Saludos y confirmaciones cortas (ES / EN)
  if (
    /^(ok|okay|va|listo|gracias|hola|buenas|buen dia|buenas tardes|buenas noches|hello|hi|hey|thanks|thank you)[.!]?$/i.test(
      m
    )
  ) {
    return {
      category: 'greeting_ack',
      useApi: false,
      reply: isEn
        ? 'Ready! What issue or error are you seeing on the school platform or network so I can help you?'
        : '¡Listo! ¿Qué falla o error estás viendo en la plataforma escolar o en la red para ayudarte?'
    };
  }

  // Ubicación del Departamento de TI
  if (isItLocationQuestion(message)) {
    return {
      category: 'it_location',
      useApi: false,
      reply: isEn
        ? 'IT / Systems Department Location:\nVisit the Systems / Information Technology area on campus during business hours or check your institution’s official directory for in-person support.'
        : 'Ubicación del Departamento de Tecnologías de la Información (TI / Sistemas):\n' +
            'Acude al área de Sistemas / Tecnologías de la Información del plantel en horario laboral ' +
            'o consulta el directorio oficial de tu institución si necesitas atención presencial.'
    };
  }

  // Fuera de alcance (matemáticas / geografía)
  if (isOutOfDomain(message)) {
    return {
      category: 'out_of_domain',
      useApi: false,
      reply: isEn
        ? 'Limited Scope:\nI am only designed to provide technical support for the school platform; I do NOT perform math calculations or answer general knowledge topics (except questions about the IT Department location). Are you experiencing an access, network, HTTP error, or school module issue?'
        : 'Mi alcance es limitado:\n' +
            'Solo estoy diseñado para brindarte ayuda de soporte técnico de la plataforma escolar; ' +
            'NO realizo operaciones matemáticas ni respondo temas que no sean para brindar ayuda ' +
            '(salvo preguntas sobre dónde se encuentra el Departamento de Tecnologías de la Información). ' +
            '¿Presentas alguna falla de acceso, red, error HTTP o trámite?'
    };
  }

  // Módulo para Maestros / Docentes
  if (
    /\b(maestro|maestra|maestros|docente|docentes|profesor|profesora|lista|asistencia|capturar calificaciones|subir calificaciones|acta|actas|grupo|grupos|teacher|faculty|gradebook|attendance)\b/.test(
      m
    )
  ) {
    return {
      category: 'teachers_support',
      useApi: false,
      reply: isEn
        ? 'Teacher & Faculty Support:\n1. Verify that the active academic term and assigned group are selected.\n2. If grade submission or attendance lists fail to save, refresh with Ctrl + F5 and check that no special characters break the form.\n3. If a subject or group is missing from your load, report it to Academic Coordination or IT with the course code.'
        : 'Soporte para Maestros y Docentes:\n' +
            '1. Verifica que tengas seleccionado el ciclo o periodo activo y el grupo correcto.\n' +
            '2. Si no guarda calificaciones o pase de lista, recarga con Ctrl + F5 y revisa que tu sesión no haya expirado.\n' +
            '3. Si no te aparece una materia o grupo asignado, repórtalo a Coordinación Académica o TI con la clave de la materia.'
    };
  }

  // Módulo para Papás / Tutores / Pagos y Colegiaturas
  if (
    /\b(papa|papá|papas|papás|mama|mamá|tutor|tutores|padre|madre|hijo|hija|colegiatura|colegiaturas|pago|pagos|recibo|factura|adeudo|estado de cuenta|parent|tuition|payment|billing|fee)\b/.test(
      m
    )
  ) {
    return {
      category: 'parents_billing',
      useApi: false,
      reply: isEn
        ? 'Parent & Tuition Portal Support:\n1. Check that you are logged in with the parent/guardian account linked to the student’s ID.\n2. If a tuition payment does not reflect immediately, wait for bank clearing (24–48 business hours) and keep your payment receipt.\n3. For billing, invoices, or enrollment holds due to balance, contact School Administration / Finance with the student ID.'
        : 'Soporte para Papás, Tutores y Colegiaturas:\n' +
            '1. Verifica que ingreses con la cuenta de padre/tutor vinculada a la matrícula del alumno.\n' +
            '2. Si realizaste un pago de colegiatura y aún no se refleja, considera el tiempo de validación bancaria (24 a 48 h hábiles) y conserva tu comprobante.\n' +
            '3. Para facturación, recibos o desbloqueo de inscripción por adeudo, acude o escribe a Caja / Administración Escolar con la matrícula.'
    };
  }

  // Módulo de recuperación de contraseña / cuenta bloqueada
  if (
    /\b(olvide|olvidar|recuperar|restablecer|cambiar|bloqueo|bloqueada|bloqueado|contrasena|contraseña|password|correo de recuperacion|forgot|reset|locked|unlock)\b/.test(
      m
    )
  ) {
    return {
      category: 'password_recovery',
      useApi: false,
      reply: isEn
        ? 'Password & Locked Account Help:\n1. Use the "Forgot password?" option on the login screen and check your inbox or spam folder.\n2. If your account was locked after multiple attempts, wait a few minutes before retrying.\n3. If you do not receive the reset link or remain locked out, report it to IT with your student/staff ID and full name.'
        : 'Ayuda con Contraseña y Cuenta Bloqueada:\n' +
            '1. Usa la opción "¿Olvidaste tu contraseña?" en el acceso y revisa tu bandeja de entrada o correo no deseado (spam).\n' +
            '2. Si tu cuenta se bloqueó por varios intentos, espera unos minutos antes de volver a intentar.\n' +
            '3. Si no te llega el enlace o sigue bloqueada, repórtalo a Sistemas / TI con tu matrícula y nombre completo.'
    };
  }

  // Módulo 1: Infraestructura / Caídas / Errores 5xx
  if (
    /\b(caida|caido|cayo|no carga|no abre|500|502|503|504|bad gateway|gateway timeout|servidor|cloud|instancia|saturad|lento|lenta|no jala|down|not loading|server error|slow)\b/.test(
      m
    )
  ) {
    return {
      category: 'infrastructure',
      useApi: false,
      reply: isEn
        ? 'Infrastructure & Availability Module:\n1. Hard-refresh the page with Ctrl + F5 and try an incognito/private window.\n2. Errors 502, 503, or 504 usually indicate temporary server load or restart.\n3. Wait 1–2 minutes and retry; if it persists, report the exact time and error code to IT.'
        : 'Módulo de Infraestructura y Disponibilidad:\n' +
            '1. Recarga la página con Ctrl + F5 y prueba en una ventana de incógnito.\n' +
            '2. Si ves errores 502, 503 o 504, suele ser saturación o reinicio temporal del servicio.\n' +
            '3. Espera 1 o 2 minutos y reintenta; si persiste, reporta la hora exacta y el código de error a TI.'
    };
  }

  // Módulo 2: Autenticación / Permisos / 4xx / SSL / CORS
  if (
    /\b(login|iniciar sesion|sesion|usuario|matricula|token|401|403|419|unauthorized|forbidden|ssl|certificado|cors|acceso|sign in|session|access denied|certificate)\b/.test(
      m
    )
  ) {
    return {
      category: 'authentication',
      useApi: false,
      reply: isEn
        ? 'Authentication & Access Module:\n1. Double-check your institutional ID/email and make sure Caps Lock is off.\n2. Clear site cookies/cache for the school portal and sign in again.\n3. If you see 401/403 or a certificate error, your session may have expired or your account needs IT verification.'
        : 'Módulo de Autenticación y Acceso:\n' +
            '1. Verifica tu matrícula/correo institucional y que no tengas Bloq Mayús activo.\n' +
            '2. Borra cookies o datos del sitio para el portal escolar y vuelve a iniciar sesión.\n' +
            '3. Si marca 401/403 o fallo de certificado, es probable que tu sesión haya expirado o requiera validación de cuenta con TI.'
    };
  }

  // Módulo 3: Red / DNS / Conectividad
  if (
    /\b(red|wifi|internet|dns|nxdomain|timeout|ping|ip|proxy|vpn|sin conexion|desconect|network|connection|offline|disconnected)\b/.test(
      m
    )
  ) {
    return {
      category: 'network',
      useApi: false,
      reply: isEn
        ? 'Network & Connectivity Module:\n1. Switch networks temporarily (e.g., Wi-Fi to mobile hotspot or vice versa) and disable any VPN/proxy.\n2. If a DNS error appears, try public DNS (8.8.8.8 or 1.1.1.1) or restart your network adapter/router.\n3. If it loads on another network, the issue is with your local or campus network.'
        : 'Módulo de Red y Conectividad:\n' +
            '1. Cambia temporalmente de red (por ejemplo, de Wi-Fi a datos móviles o viceversa) y desactiva VPN/proxy si usas.\n' +
            '2. Si aparece error de DNS, intenta cambiar a DNS públicos (8.8.8.8 o 1.1.1.1) o reiniciar tu adaptador/módem.\n' +
            '3. Si en otra red sí carga, el problema está en tu red local o en la red del campus.'
    };
  }

  // Módulo de inscripción / alta a cursos
  if (
    /\b(inscribir|inscribirme|inscripcion|curso|cursos|matricular|matricularme|alta|darme de alta|clase|clases|enroll|enrollment|register|course|courses)\b/.test(
      m
    )
  ) {
    return {
      category: 'course_enrollment',
      useApi: false,
      reply: isEn
        ? 'Course Enrollment Help:\n1. The course may be temporarily closed; wait for your professor to enable it.\n2. Ask your professor for the enrollment key/password if one is required.\n3. The course may not yet be activated for student self-enrollment.'
        : 'Ayuda para Inscripción a Cursos:\n' +
            '1. El curso tal vez está cerrado temporalmente; deja que tu profesor lo active.\n' +
            '2. Pregúntale a tu profesor la contraseña en caso de tener.\n' +
            '3. El curso aún no está activado para poderse dar de alta.'
    };
  }

  // Módulo de entrega / subida de actividades
  if (
    /\b(subir|act|activ|actividad|actividades|archivo|archivos|adjuntar|entregar|entrega|evidencia|evidencias|upload|submit|submission|assignment|homework|attach)\b/.test(
      m
    )
  ) {
    return {
      category: 'assignments_upload',
      useApi: false,
      reply: isEn
        ? 'Assignment & File Upload Help:\nTo guide you better, what happens when you try to upload? (Error message, infinite loading, closed deadline, or file picker issue?)\n\nMeanwhile, check:\n1. Format & size: ensure the file matches the allowed format (e.g., PDF) and size limit.\n2. Deadline & session: confirm the activity is still open and your session has not expired.\n3. Quick retry: close the file if open in another app, refresh with Ctrl + F5, or try another browser/network.'
        : 'Ayuda para Subir Actividades:\n' +
            'Para orientarte mejor, ¿qué te pasa exactamente al intentar subirla? (¿Te marca error, se queda cargando, ya cerró la entrega o no te deja seleccionar archivo?)\n\n' +
            'Mientras tanto, revisa esto:\n' +
            '1. Formato y peso: confirma que el archivo cumpla con el formato solicitado (por ejemplo, PDF o el indicado por tu docente) y no supere el límite de tamaño.\n' +
            '2. Fecha y sesión: verifica que la actividad siga habilitada en el periodo activo y que tu sesión no haya caducado.\n' +
            '3. Cierre y prueba rápida: cierra el archivo si lo tienes abierto en otro programa, recarga con Ctrl + F5 o prueba en otra pestaña/red.'
    };
  }

  // Módulo 4: Académico / Plataforma escolar / Trámites
  if (
    /\b(materia|materias|calificacion|calificaciones|boleta|horario|reinscripcion|tarea|examen|moodle|plataforma|portal|escolar|404|grades|schedule|transcript|exam|school platform)\b/.test(
      m
    )
  ) {
    return {
      category: 'academic',
      useApi: false,
      reply: isEn
        ? 'School Platform & Academic Procedures:\n1. Check that the active academic term/semester is selected.\n2. If subjects, grades, or modules show 404, confirm with School Services or academic coordination.\n3. If an error occurs when saving forms or files, verify file size and format.'
        : 'Módulo de Plataforma Escolar y Trámites:\n' +
            '1. Revisa el periodo o ciclo activo seleccionado en la plataforma.\n' +
            '2. Si no ves materias, calificaciones o te marca 404 en un módulo específico, confirma con Control Escolar o coordinación académica.\n' +
            '3. Si el error ocurre al subir archivos o guardar formularios, revisa el formato y peso del archivo.'
    };
  }

  // Adjunto sin regla directa: consultar API externa si existe, con fallback local
  if (meta.attachmentName) {
    const extracto = meta.extractedText
      ? isEn
        ? `\nDetected text in attachment: "${meta.extractedText.slice(0, 180).replace(/\s+/g, ' ')}"`
        : `\nTexto detectado en el adjunto: "${meta.extractedText.slice(0, 180).replace(/\s+/g, ' ')}"`
      : isEn
        ? '\nAttachment received (document or screenshot without extracted text).'
        : '\nArchivo recibido (documento o captura sin texto extraído).';

    return {
      category: 'attachment_review',
      useApi: true,
      reply: isEn
        ? `File Analysis (${meta.attachmentName}):${extracto}\nTo give you an exact fix, tell me what error message appears on screen or which module is failing (login, enrollment, upload, or network).`
        : `Análisis de archivo (${meta.attachmentName}):${extracto}\n` +
            'Para darte una solución exacta, dime qué mensaje de error se ve en la pantalla o en qué módulo ocurre (acceso, inscripción, entrega de actividad o red).'
    };
  }

  // Caso general: consultar API externa si existe, con fallback local
  return {
    category: 'general',
    useApi: true,
    reply: isEn
      ? 'School Technical Support:\nMy main role is to help you with school platform errors, network issues, courses, teacher/parent portal questions, or the IT Department location. Tell me what error message or problem you are seeing.'
      : 'Soporte Técnico Escolar:\n' +
          'Mi principal función es brindarte ayuda e información sobre posibles errores en tu plataforma, ' +
          'problemas de red, fallas en módulos escolares o la ubicación del Departamento de TI. ' +
          'Cuéntame qué mensaje o falla ves exactamente.'
  };
}

async function consultarApiExterna(message, session, meta = {}) {
  if (!GEMINI_API_KEY) {
    return null;
  }

  const recentHistory = session.history
    .slice(-6)
    .map((item) => `${item.role === 'user' ? 'Usuario' : 'Asistente'}: ${item.text}`)
    .join('\n');

  const systemInstruction =
    'Eres un asistente de soporte técnico de una plataforma escolar (español e inglés). ' +
    'Ayudas a alumnos, maestros y papás con errores de plataforma, acceso, contraseñas, red/DNS, inscripción a cursos, subida de actividades, pagos/colegiaturas o ubicación de TI. ' +
    'No resuelvas tareas de matemáticas ni preguntas de geografía ajena a soporte escolar. ' +
    'Responde de forma clara, breve y práctica en el idioma del usuario.';

  const promptParts = [
    recentHistory ? `Contexto reciente:\n${recentHistory}` : '',
    meta.attachmentName ? `Archivo adjunto: ${meta.attachmentName}` : '',
    meta.extractedText ? `Texto extraído: ${String(meta.extractedText).slice(0, 2000)}` : '',
    `Mensaje actual: ${message}`
  ]
    .filter(Boolean)
    .join('\n\n');

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    GEMINI_MODEL
  )}:generateContent`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': GEMINI_API_KEY
    },
    body: JSON.stringify({
      systemInstruction: {
        parts: [{ text: systemInstruction }]
      },
      contents: [
        {
          role: 'user',
          parts: [{ text: promptParts }]
        }
      ],
      generationConfig: {
        temperature: 0.3,
        maxOutputTokens: 350
      }
    }),
    signal: AbortSignal.timeout(EXTERNAL_API_TIMEOUT_MS)
  });

  if (!response.ok) {
    const errorBody = await response.text().catch(() => '');
    throw new Error(`API externa respondió con HTTP ${response.status}: ${errorBody}`);
  }

  const data = await response.json();
  const candidateText =
    data &&
    Array.isArray(data.candidates) &&
    data.candidates[0] &&
    data.candidates[0].content &&
    Array.isArray(data.candidates[0].content.parts)
      ? data.candidates[0].content.parts
          .map((part) => (typeof part.text === 'string' ? part.text : ''))
          .join('')
          .trim()
      : '';

  return candidateText || null;
}

async function classifyAndRespond(message, session, meta = {}) {
  const ruleResult = classifyByRules(message, session, meta);
  session.lastCategory = ruleResult.category;

  if (ruleResult.useApi && GEMINI_API_KEY) {
    try {
      const apiReply = await consultarApiExterna(message, session, meta);
      if (apiReply) {
        session.lastCategory = `${ruleResult.category}_api`;
        return apiReply;
      }
    } catch (err) {
      console.warn('Fallback a regla local por error en API externa:', err.message || err);
    }
  }

  return ruleResult.reply;
}

async function handleChatRequest(req, res) {
  try {
    const body = req.body || {};
    const rawMessage =
      typeof body.message === 'string'
        ? body.message
        : typeof body.prompt === 'string'
          ? body.prompt
          : typeof body.text === 'string'
            ? body.text
            : null;

    if (typeof rawMessage !== 'string') {
      return res.status(400).json({ error: 'El mensaje debe ser texto.' });
    }

    const trimmed = rawMessage.trim();
    if (!trimmed) {
      return res.status(400).json({ error: 'Escribe un mensaje o adjunta un archivo antes de enviar.' });
    }

    const message = trimmed.slice(0, MAX_MESSAGE_LENGTH);
    const session = getOrCreateSession(body.sessionId);

    const now = Date.now();
    if (now - session.lastMessageAt < MIN_INTERVAL_MS) {
      return res.status(429).json({
        error: 'Estás enviando mensajes muy rápido. Espera un momento e intenta de nuevo.'
      });
    }
    session.lastMessageAt = now;

    const reply = await classifyAndRespond(message, session, {
      attachmentName: typeof body.attachmentName === 'string' ? body.attachmentName : null,
      extractedText: typeof body.extractedText === 'string' ? body.extractedText : null
    });

    session.history.push(
      { role: 'user', text: message, at: now },
      { role: 'bot', text: reply, at: now }
    );
    if (session.history.length > MAX_HISTORY) {
      session.history.splice(0, session.history.length - MAX_HISTORY);
    }

    return res.json({
      sessionId: session.id,
      category: session.lastCategory,
      reply,
      response: reply,
      message: reply
    });
  } catch (err) {
    console.error('Error en chat:', err);
    return res.status(500).json({ error: 'Ocurrió un error interno al procesar tu mensaje.' });
  }
}

app.post('/reportar', handleChatRequest);
app.post('/api/chat', handleChatRequest);
app.post('/chat', handleChatRequest);

// Ruta principal
app.get('/', (req, res) => {
  const indexInPublic = path.join(__dirname, 'public', 'index.html');
  const indexInRoot = path.join(__dirname, 'index.html');
  if (fs.existsSync(indexInPublic)) {
    return res.sendFile(indexInPublic);
  }
  if (fs.existsSync(indexInRoot)) {
    return res.sendFile(indexInRoot);
  }
  return res.status(404).send('No se encontró index.html');
});

// Manejo global de JSON mal formado o errores de payload
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.parse.failed' || err.type === 'entity.too.large')) {
    return res.status(400).json({ error: 'Petición inválida o demasiado grande.' });
  }
  console.error('Error no controlado:', err);
  return res.status(500).json({ error: 'Error interno del servidor.' });
});

app.listen(PORT, () => {
  console.log(`Servidor ejecutándose en puerto ${PORT}`);
});