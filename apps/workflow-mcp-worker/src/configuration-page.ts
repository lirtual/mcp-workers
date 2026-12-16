// Retain the existing management surface until the independently approved cutover.
import {configurationPage as renderConfiguration} from '../../configuration-worker/src/configuration-page.ts';
import {ownerPortalNavigation,ownerPortalNavigationStyles} from './owner-portal-navigation.ts';
export function configurationPage(nonce:string,signIn:string){
 return renderConfiguration(nonce,signIn,{html:ownerPortalNavigation('configuration'),styles:ownerPortalNavigationStyles});
}
