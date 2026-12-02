package space.veneno.dusky

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager

/**
 * Segura a call com o app minimizado ou com a tela apagada.
 *
 * O Android para (ou corta o microfone de) app que não está na frente. Um "serviço em primeiro
 * plano" com notificação fixa é o jeito oficial de dizer "estou numa call" — é o que o Discord e o
 * WhatsApp fazem. Enquanto ele roda:
 *   - o processo (e o WebView, com a call dentro) não é morto pra liberar memória;
 *   - o microfone continua liberado em segundo plano (tipo "microphone");
 *   - um wake lock parcial e um wifi lock seguram o processador e o Wi-Fi com a tela apagada.
 *
 * Quem liga e desliga é o site (via MainActivity.Bridge.callState): entrou na call -> START,
 * mudou o mudo -> START de novo (só atualiza a notificação), saiu -> STOP.
 * Os botões da notificação (mutar / sair) voltam pro site por [actionListener].
 */
class CallService : Service() {

    companion object {
        const val ACTION_START = "dusky.call.START"
        const val ACTION_STOP = "dusky.call.STOP"
        const val ACTION_MUTE = "dusky.call.MUTE"
        const val ACTION_DEAFEN = "dusky.call.DEAFEN"
        const val ACTION_LEAVE = "dusky.call.LEAVE"
        const val EXTRA_CHANNEL = "channel"
        const val EXTRA_MUTED = "muted"
        const val EXTRA_DEAFENED = "deafened"

        private const val CHANNEL_ID = "call"
        private const val NOTIFICATION_ID = 1

        /** a tela principal escuta os botões da notificação ("mute", "deafen", "leave") */
        @Volatile
        var actionListener: ((String) -> Unit)? = null

        @Volatile
        var running = false
            private set

        @Volatile
        private var instance: CallService? = null

        /** entrou na call (com o app na frente) ou mudou o mudo. Já rodando: só troca a notificação
         *  (o Android 12+ não deixa pedir serviço em primeiro plano com o app minimizado) */
        fun start(ctx: Context, channel: String, muted: Boolean, deafened: Boolean) {
            val svc = instance
            if (svc != null && svc.foreground) {
                svc.update(channel, muted, deafened)
                return
            }
            val i = Intent(ctx, CallService::class.java)
                .setAction(ACTION_START)
                .putExtra(EXTRA_CHANNEL, channel)
                .putExtra(EXTRA_MUTED, muted)
                .putExtra(EXTRA_DEAFENED, deafened)
            try {
                ctx.startForegroundService(i)
            } catch (e: Exception) {
                android.util.Log.w("dusky", "não deu pra segurar a call em segundo plano: $e")
            }
        }

        fun stop(ctx: Context) {
            if (!running) return
            ctx.startService(Intent(ctx, CallService::class.java).setAction(ACTION_STOP))
        }
    }

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var foreground = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
    }

    fun update(channel: String, muted: Boolean, deafened: Boolean) {
        getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, buildNotification(channel, muted, deafened))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START -> {
                val channel = intent.getStringExtra(EXTRA_CHANNEL) ?: "call"
                val muted = intent.getBooleanExtra(EXTRA_MUTED, false)
                val deafened = intent.getBooleanExtra(EXTRA_DEAFENED, false)
                goForeground(buildNotification(channel, muted, deafened))
                acquireLocks()
                running = true
            }
            ACTION_MUTE -> actionListener?.invoke("mute")
            ACTION_DEAFEN -> actionListener?.invoke("deafen")
            ACTION_LEAVE -> {
                actionListener?.invoke("leave")
                // sem a tela viva pra responder (raro), sai do serviço mesmo assim
                if (actionListener == null) shutdown()
            }
            ACTION_STOP -> shutdown()
            else -> if (!foreground) shutdown() // reiniciado pelo sistema sem call: não fica à toa
        }
        // o sistema não recria o serviço sozinho: sem a página, não tem call pra segurar
        return START_NOT_STICKY
    }

    private fun goForeground(n: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            // "microphone" só com a permissão dada (senão o Android derruba o app); sem microfone,
            // a call continua tocando o som dos outros: "mediaPlayback"
            val hasMic = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
            var type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            if (hasMic && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            try {
                startForeground(NOTIFICATION_ID, n, type)
            } catch (e: Exception) {
                // Android 14+: microfone em segundo plano só se o serviço começou com o app na frente
                startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
            }
        } else {
            startForeground(NOTIFICATION_ID, n)
        }
        foreground = true
    }

    private fun buildNotification(channel: String, muted: Boolean, deafened: Boolean): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        if (nm.getNotificationChannel(CHANNEL_ID) == null) {
            val ch = NotificationChannel(CHANNEL_ID, "Call em andamento", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Aparece enquanto você está numa call, pra ela continuar com o app minimizado."
                setShowBadge(false)
                setSound(null, null)
            }
            nm.createNotificationChannel(ch)
        }
        val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val open = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT),
            piFlags,
        )
        fun action(act: String, req: Int) = PendingIntent.getService(this, req, Intent(this, CallService::class.java).setAction(act), piFlags)

        val status = when {
            deafened -> "ensurdecido"
            muted -> "microfone mutado"
            else -> "microfone aberto"
        }
        return Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_call)
            .setContentTitle("em call · $channel")
            .setContentText(status)
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_CALL)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .addAction(Notification.Action.Builder(null, if (muted) "desmutar" else "mutar", action(ACTION_MUTE, 1)).build())
            .addAction(Notification.Action.Builder(null, if (deafened) "ouvir" else "ensurdecer", action(ACTION_DEAFEN, 2)).build())
            .addAction(Notification.Action.Builder(null, "sair da call", action(ACTION_LEAVE, 3)).build())
            .build()
    }

    private fun acquireLocks() {
        if (wakeLock == null) {
            val pm = getSystemService(PowerManager::class.java)
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "dusky:call").apply {
                setReferenceCounted(false)
                acquire(6 * 60 * 60 * 1000L) // teto de 6 h, por segurança
            }
        }
        if (wifiLock == null) {
            val wm = applicationContext.getSystemService(WifiManager::class.java)
            @Suppress("DEPRECATION")
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) WifiManager.WIFI_MODE_FULL_LOW_LATENCY else WifiManager.WIFI_MODE_FULL_HIGH_PERF
            wifiLock = wm?.createWifiLock(mode, "dusky:call")?.apply {
                setReferenceCounted(false)
                acquire()
            }
        }
    }

    private fun shutdown() {
        running = false
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
        wifiLock?.let { if (it.isHeld) it.release() }
        wifiLock = null
        if (foreground) stopForeground(STOP_FOREGROUND_REMOVE)
        foreground = false
        stopSelf()
    }

    override fun onDestroy() {
        running = false
        if (instance === this) instance = null
        wakeLock?.let { if (it.isHeld) it.release() }
        wifiLock?.let { if (it.isHeld) it.release() }
        super.onDestroy()
    }

    // tirou o app da lista de recentes: a página (e a call) morreu junto — some com a notificação
    override fun onTaskRemoved(rootIntent: Intent?) {
        shutdown()
        super.onTaskRemoved(rootIntent)
    }
}
