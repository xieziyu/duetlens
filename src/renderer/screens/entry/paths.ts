/** 仓库路径在 UI 上一律拆成「名字 + 上级目录」两段:名字是识别凭据,目录只做消歧。 */
export { basename as baseName, parentDir } from '../../utils/paths';
