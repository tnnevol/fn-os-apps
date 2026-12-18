import type { AppRouteRecord } from '@/types/router'

/**
 * 设置：常规设置 + 访问控制。
 *
 * 两页合并成一页：访问控制只有几个开关（强制登录、密码、签名），
 * 单独占一个菜单不值当；它们同属「这台应用怎么被访问」的配置。
 */
export const settingsRoutes: AppRouteRecord = {
  name: 'SettingsGeneral',
  path: '/settings/general',
  component: '/settings/general',
  meta: {
    title: 'menus.settings.title',
    keepAlive: true,
    icon: 'ri:settings-3-line'
  }
}
