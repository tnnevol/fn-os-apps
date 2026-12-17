import { AppRouteRecordRaw } from '@/utils/router'

/**
 * 静态路由配置（不需要权限就能访问的路由）
 *
 * 属性说明：
 * isHideTab: true 表示不在标签页中显示
 *
 * 注意事项：
 * 1、path、name 不要和动态路由冲突，否则会导致路由冲突无法访问
 * 2、静态路由不管是否登录都可以访问
 */
export const staticRoutes: AppRouteRecordRaw[] = [
  // 不需要登录就能访问的路由示例
  // {
  //   path: '/welcome',
  //   name: 'WelcomeStatic',
  //   component: () => import('@views/dashboard/console/index.vue'),
  //   meta: { title: 'menus.dashboard.title' }
  // },
  // 本应用没有账号体系：身份由飞牛统一网关（生产）或后端开发身份（开发）提供，
  // 因此不注册 login / register / forget-password 三条路由。
  /*
   * 旧路径重定向。
   *
   * 菜单平铺后父路径（/account、/metadata、/settings）不再有对应页面，
   * 访问控制并入设置、任务并入元数据包，旧书签与外部链接要能落到新页。
   * 放在通配 404 之前，否则会先被 404 捕获。
   */
  { path: '/', redirect: '/dashboard/console', meta: { isHideTab: true } },
  { path: '/account', redirect: '/account/pan', meta: { isHideTab: true } },
  { path: '/metadata', redirect: '/metadata/packages', meta: { isHideTab: true } },
  { path: '/metadata/tasks', redirect: '/metadata/packages', meta: { isHideTab: true } },
  { path: '/account/access', redirect: '/settings/general', meta: { isHideTab: true } },
  { path: '/settings', redirect: '/settings/general', meta: { isHideTab: true } },
  // 元数据同步已并入元数据页的标签页，旧链接统一跳过去
  { path: '/settings/sync', redirect: '/metadata/packages', meta: { isHideTab: true } },
  {
    path: '/403',
    name: 'Exception403',
    component: () => import('@views/exception/403/index.vue'),
    meta: { title: '403', isHideTab: true }
  },
  {
    path: '/:pathMatch(.*)*',
    name: 'Exception404',
    component: () => import('@views/exception/404/index.vue'),
    meta: { title: '404', isHideTab: true }
  },
  {
    path: '/500',
    name: 'Exception500',
    component: () => import('@views/exception/500/index.vue'),
    meta: { title: '500', isHideTab: true }
  }
]
