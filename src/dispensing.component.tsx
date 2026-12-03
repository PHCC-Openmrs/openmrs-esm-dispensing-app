import React from 'react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { Tile } from '@carbon/react';
import {
  ConfigurableLink,
  ExtensionSlot,
  isDesktop,
  useConfig,
  useLayoutType,
  useLeftNav,
  userHasAccess,
  useSession,
} from '@openmrs/esm-framework';
import { type PharmacyConfig } from './config-schema';
import { PRIVILEGE_VIEW_DISPENSING } from './constants';
import styles from './dispensing.scss';

export default function Dispensing() {
  const { leftNavMode } = useConfig<PharmacyConfig>();
  const layout = useLayoutType();
  const session = useSession();

  const basePath = window.spaBase + '/dispensing';
  useLeftNav({ name: 'homepage-dashboard-slot', basePath, mode: leftNavMode });

  // The page is reachable by typing its URL, so it must check the same
  // privilege that decides whether its link is shown.
  if (!userHasAccess(PRIVILEGE_VIEW_DISPENSING, session?.user)) {
    return <NoAccess />;
  }

  return (
    <div
      className={classNames([
        isDesktop(layout) ? styles.desktopContainer : '',
        leftNavMode === 'normal' ? styles.hasLeftNav : '',
      ])}>
      <ExtensionSlot name="dispensing-dashboard-slot" />
    </div>
  );
}

function NoAccess() {
  const { t } = useTranslation();

  return (
    <Tile className={styles.noAccess}>
      <h2 className={styles.noAccessTitle}>{t('noAccessTitle', "You don't have access to this page")}</h2>
      <p>{t('noDispensingAccessMessage', 'Your role is not allowed to use dispensing.')}</p>
      <ConfigurableLink to="${openmrsSpaBase}/home">{t('goToHome', 'Go to home page')}</ConfigurableLink>
    </Tile>
  );
}
