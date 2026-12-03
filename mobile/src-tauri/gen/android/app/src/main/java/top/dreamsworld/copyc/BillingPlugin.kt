package top.dreamsworld.copyc

import android.app.Activity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.android.billingclient.api.BillingClient
import com.android.billingclient.api.BillingClient.BillingResponseCode
import com.android.billingclient.api.BillingClient.ProductType
import com.android.billingclient.api.BillingClientStateListener
import com.android.billingclient.api.BillingFlowParams
import com.android.billingclient.api.BillingResult
import com.android.billingclient.api.PendingPurchasesParams
import com.android.billingclient.api.ProductDetails
import com.android.billingclient.api.Purchase
import com.android.billingclient.api.PurchasesUpdatedListener
import com.android.billingclient.api.QueryProductDetailsParams
import com.android.billingclient.api.QueryPurchasesParams

@InvokeArg
class ProductsArgs {
  var inapp: Array<String> = emptyArray()
  var subs: Array<String> = emptyArray()
}

@InvokeArg
class BuyArgs {
  var productId: String = ""
  var subscription: Boolean = false
  /** CopyC 帳號 ID：交給 Google，伺服器確認購買時用來比對是不是這個帳號買的 */
  var accountId: String = ""
}

/**
 * Google Play 帳單系統（會員支持）：查商品與當地價格、購買、列出還沒交給伺服器的購買。
 * 確認、消耗（一次性）與確認收到（訂閱）都由伺服器向 Google 處理，這裡只負責購買畫面。
 */
@TauriPlugin
class BillingPlugin(private val activity: Activity) : Plugin(activity), PurchasesUpdatedListener {
  private var client: BillingClient? = null
  private val details = mutableMapOf<String, ProductDetails>()
  @Volatile private var pendingBuy: Invoke? = null

  private fun connect(onReady: (BillingClient) -> Unit, onError: (String) -> Unit) {
    val c = client ?: BillingClient.newBuilder(activity)
      .setListener(this)
      .enablePendingPurchases(PendingPurchasesParams.newBuilder().enableOneTimeProducts().build())
      .build()
      .also { client = it }
    if (c.isReady) {
      onReady(c)
      return
    }
    c.startConnection(object : BillingClientStateListener {
      override fun onBillingSetupFinished(result: BillingResult) {
        if (result.responseCode == BillingResponseCode.OK) onReady(c) else onError(result.debugMessage.ifBlank { "unavailable" })
      }

      override fun onBillingServiceDisconnected() {}
    })
  }

  /** 商品與當地價格（例如 RM4.49）。查不到的商品（例如後台還沒建立）不會出現在清單裡。 */
  @Command
  fun products(invoke: Invoke) {
    val args = invoke.parseArgs(ProductsArgs::class.java)
    connect({ c ->
      val out = JSArray()
      val groups = listOf(args.inapp.toList() to ProductType.INAPP, args.subs.toList() to ProductType.SUBS).filter { it.first.isNotEmpty() }
      if (groups.isEmpty()) {
        invoke.resolve(JSObject().put("products", out))
        return@connect
      }
      var left = groups.size
      for ((ids, type) in groups) {
        val params = QueryProductDetailsParams.newBuilder()
          .setProductList(ids.map { QueryProductDetailsParams.Product.newBuilder().setProductId(it).setProductType(type).build() })
          .build()
        c.queryProductDetailsAsync(params) { result, found ->
          synchronized(out) {
            if (result.responseCode == BillingResponseCode.OK) {
              for (d in found.productDetailsList) {
                details[d.productId] = d
                val price = if (type == ProductType.SUBS) {
                  d.subscriptionOfferDetails?.firstOrNull()?.pricingPhases?.pricingPhaseList?.lastOrNull()?.formattedPrice
                } else {
                  d.oneTimePurchaseOfferDetails?.formattedPrice
                }
                out.put(JSObject().put("id", d.productId).put("price", price ?: "").put("subscription", type == ProductType.SUBS))
              }
            }
            left -= 1
            if (left == 0) invoke.resolve(JSObject().put("products", out))
          }
        }
      }
    }, { invoke.reject(it, "unavailable") })
  }

  /** 打開 Google Play 的購買畫面；買完回傳購買憑證（再交給伺服器確認）。 */
  @Command
  fun buy(invoke: Invoke) {
    val args = invoke.parseArgs(BuyArgs::class.java)
    val d = details[args.productId]
    if (d == null) {
      invoke.reject("unknown product", "unknown")
      return
    }
    connect({ c ->
      val product = BillingFlowParams.ProductDetailsParams.newBuilder().setProductDetails(d)
      if (args.subscription) {
        val offer = d.subscriptionOfferDetails?.firstOrNull()?.offerToken
        if (offer == null) {
          invoke.reject("no offer", "unknown")
          return@connect
        }
        product.setOfferToken(offer)
      }
      val params = BillingFlowParams.newBuilder()
        .setProductDetailsParamsList(listOf(product.build()))
        .setObfuscatedAccountId(args.accountId)
        .build()
      pendingBuy = invoke
      activity.runOnUiThread {
        val result = c.launchBillingFlow(activity, params)
        if (result.responseCode != BillingResponseCode.OK) {
          pendingBuy = null
          invoke.reject(result.debugMessage.ifBlank { "failed" }, code(result.responseCode))
        }
      }
    }, { invoke.reject(it, "unavailable") })
  }

  override fun onPurchasesUpdated(result: BillingResult, purchases: MutableList<Purchase>?) {
    val invoke = pendingBuy ?: return
    pendingBuy = null
    if (result.responseCode != BillingResponseCode.OK) {
      invoke.reject(result.debugMessage.ifBlank { "failed" }, code(result.responseCode))
      return
    }
    val p = purchases?.firstOrNull()
    if (p == null) {
      invoke.reject("no purchase", "failed")
      return
    }
    invoke.resolve(json(p))
  }

  /** 已付款、但伺服器還沒處理（沒消耗／沒確認收到）的購買：例如買完 App 就被關掉。 */
  @Command
  fun unfinished(invoke: Invoke) {
    connect({ c ->
      val out = JSArray()
      var left = 2
      for (type in listOf(ProductType.INAPP, ProductType.SUBS)) {
        c.queryPurchasesAsync(QueryPurchasesParams.newBuilder().setProductType(type).build()) { result, list ->
          synchronized(out) {
            if (result.responseCode == BillingResponseCode.OK) {
              for (p in list) {
                if (p.purchaseState == Purchase.PurchaseState.PURCHASED && !p.isAcknowledged) out.put(json(p).put("subscription", type == ProductType.SUBS))
              }
            }
            left -= 1
            if (left == 0) invoke.resolve(JSObject().put("purchases", out))
          }
        }
      }
    }, { invoke.reject(it, "unavailable") })
  }

  /** 這個 Google Play 帳號目前的訂閱（包含已取消、但這一期還沒結束的）：autoRenewing 為 false 代表已取消。 */
  @Command
  fun subscriptions(invoke: Invoke) {
    connect({ c ->
      c.queryPurchasesAsync(QueryPurchasesParams.newBuilder().setProductType(ProductType.SUBS).build()) { result, list ->
        val out = JSArray()
        if (result.responseCode == BillingResponseCode.OK) {
          for (p in list) {
            if (p.purchaseState == Purchase.PurchaseState.PURCHASED) out.put(json(p).put("autoRenewing", p.isAutoRenewing))
          }
        }
        invoke.resolve(JSObject().put("subscriptions", out))
      }
    }, { invoke.reject(it, "unavailable") })
  }

  private fun json(p: Purchase): JSObject = JSObject()
    .put("token", p.purchaseToken)
    .put("productId", p.products.firstOrNull() ?: "")
    .put("pending", p.purchaseState == Purchase.PurchaseState.PENDING)

  private fun code(responseCode: Int): String = when (responseCode) {
    BillingResponseCode.USER_CANCELED -> "cancelled"
    BillingResponseCode.ITEM_ALREADY_OWNED -> "owned"
    BillingResponseCode.BILLING_UNAVAILABLE, BillingResponseCode.SERVICE_UNAVAILABLE, BillingResponseCode.SERVICE_DISCONNECTED -> "unavailable"
    else -> "failed"
  }
}
