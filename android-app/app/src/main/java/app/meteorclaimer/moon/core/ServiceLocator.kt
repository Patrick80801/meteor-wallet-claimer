package app.meteorclaimer.moon.core

import android.content.Context
import app.meteorclaimer.moon.engine.ClaimEngine

object ServiceLocator {
    @Volatile
    private var initialized = false

    lateinit var store: AppStore
        private set
    lateinit var crypto: VaultCrypto
        private set
    lateinit var rpc: NearRpcClient
        private set
    lateinit var engine: ClaimEngine
        private set

    fun init(context: Context) {
        if (initialized) return
        synchronized(this) {
            if (initialized) return
            val appCtx = context.applicationContext
            crypto = VaultCrypto(appCtx)
            store = AppStore(appCtx, crypto)
            rpc = NearRpcClient()
            engine = ClaimEngine(appCtx, store, crypto, rpc)
            initialized = true
        }
    }
}
