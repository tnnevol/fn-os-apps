import type { AppRouteRecord } from '@/types/router'

/**
 * 元数据同步。
 *
 * 从「设置」里拆出来平铺到一级菜单：它有自己的开关、目录选择与
 * 定时调度，是常改项，埋在设置里每次要多点两层。
 */
export const syncRoutes: AppRouteRecord = {
  name: 'SettingsSync',
  path: '/settings/sync',
  component: '/settings/sync',
  meta: {
    title: 'menus.settings.sync',
    keepAlive: true,
    icon: 'ri:refresh-line'
  }
}
