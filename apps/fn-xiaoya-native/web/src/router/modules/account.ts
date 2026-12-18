import type { AppRouteRecord } from '@/types/router'

/**
 * 网盘授权。
 *
 * 平铺为一级菜单：访问控制已并入「设置」，账号这一组只剩一个页面，
 * 再保留可折叠父菜单只会让用户多点一次才能进入。
 */
export const accountRoutes: AppRouteRecord = {
  name: 'AccountPan',
  path: '/account/pan',
  component: '/account/pan',
  meta: {
    title: 'menus.account.pan',
    keepAlive: true,
    icon: 'ri:cloud-line'
  }
}
