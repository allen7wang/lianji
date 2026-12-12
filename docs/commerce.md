# 练迹 Pro · iOS 与 Android 商店接入

买断范围仅限双周期比较、每周至少训练两天的周数及四周成果卡。训练、模板、历史、备份和四周日历继续开放。入口为「我的 → 练迹 Pro」。本版本不处理订阅和跨平台权益迁移。

## 运行模式

| 构建 | 实际行为 |
| --- | --- |
| Web、Expo Go、未设置开关的原生构建 | 免费预览，不加载购买 SDK。价格调研仅用于收集用户意向。 |
| 已启用，但平台公钥不匹配或不完整 | 提示配置异常，不初始化 SDK，不弹出支付。 |
| 已启用且商店可用 | 查询已购权益，再核对当前一次性商品。仅展示商店返回的本地化金额。 |
| 买断商品缺失、受限或已下架 | 不允许新购。已购用户可查询权益或主动恢复。 |

## 商店商品和开关

在 App Store Connect 与 Google Play Console 绑定 `com.allenwang.lianji`，创建非消耗型一次性商品。在 RevenueCat 项目分别接入两个商店，将商品绑定到单独的永久权益 `trail_pro`，在当前 Offering 配置标准 Lifetime 包。Android 需确保该商品作为非消耗型管理。选定并测试 RevenueCat 的匿名用户恢复与权益转移策略。

只在对应构建注入以下变量。客户端不使用 RevenueCat 私密 API 密钥、商店服务账号或任何签名私钥。

| Expo 构建变量 | 取值 |
| --- | --- |
| `EXPO_PUBLIC_TRAIL_STORE_ENABLED` | 仅值为 `1` 时启用原生商店。缺省为预览。 |
| `EXPO_PUBLIC_TRAIL_RC_IOS_KEY` | 本应用的 iOS 公开 SDK Key，前缀 `appl_`。 |
| `EXPO_PUBLIC_TRAIL_RC_ANDROID_KEY` | 本应用的 Google Play 公开 SDK Key，前缀 `goog_`。 |
| `EXPO_PUBLIC_TRAIL_LIFETIME_ID` | 默认 `lianji_pro_lifetime`。可由各平台构建环境分别设置，须与该端商店商品 ID 完全一致。 |

实际支付须使用包含 `react-native-purchases@11.1.1` 的新原生构建。构建后检查 iOS 内购能力、Android 合并清单中的 `com.android.vending.BILLING` 和商店签名。预览包与商店包应分开分发。正式发布前复核构建变量，避免误发免费预览包。已成交版本如需停售，先撤下新售商品并保留 SDK 和权益查询，切勿以清除配置代替停售。

## 权益与隐私

- 只认可对应平台、商品和永久权益的活跃记录。权益集合与单项签名校验都需达到 `VERIFIED` 或 `VERIFIED_ON_DEVICE`。付款调用返回成功但缺少该权益时，提示恢复购买，不直接解锁。
- 恢复由用户主动触发。回到前台时重新查询，拒绝时间较旧的响应覆盖新退款或授权。单次进程中，商店等待付款的状态持续到确认权益，即使恢复暂未查到记录，也不会自动再下单。应用重启后依赖商店与 SDK 重新核对。
- 仅使用 RevenueCat 匿名用户模式。商店开启后，SDK 会处理核验交易所需的应用实例、商店与交易信息。客户端关闭 SDK 诊断和自动设备标识收集开关，不向 SDK 传递业务内容、账号、调研答复或自定义用户属性。对外发布前核对用户告知和商店隐私披露。
- 本地高级功能由客户端控制。若未来提供付费云端资源，需在服务端另行验证授权。

## 验收

从项目根目录执行 `node --test tests/commerce.test.mjs`。单测使用 SDK 替身，不发起商店请求。以下真实商店场景仍待在已配置的 Apple 沙盒和 Google Play 内部测试环境验证。

1. 确认只有一个买断选项。比较展示货币、价格与商店确认页。取消后保持免费，重复点击仅发起一次购买。
2. 在批准延迟付款前切换前后台、恢复空记录，仍然不可重复提交。完成购买后即时解锁，重启仍可读取权益。
3. 卸载重装后，以购买时的同平台商店账号恢复。再用没有权益的商店测试账号核实未购买状态。撤销或退款后，在 SDK 取得新结果时收回新增权益。
4. 模拟商品下架、请求失败和返回过期记录。保留恢复入口，检查原有免费功能仍可使用。

[Expo 内购指南](https://docs.expo.dev/guides/in-app-purchases/) · [RevenueCat Expo 接入](https://www.revenuecat.com/docs/getting-started/installation/expo) · [购买](https://www.revenuecat.com/docs/getting-started/making-purchases) · [恢复](https://www.revenuecat.com/docs/getting-started/restoring-purchases) · [签名验证](https://www.revenuecat.com/docs/customers/trusted-entitlements)
