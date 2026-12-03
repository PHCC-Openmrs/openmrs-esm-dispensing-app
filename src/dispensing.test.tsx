import React from 'react';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ExtensionSlot, type Session, useConfig, userHasAccess, useSession } from '@openmrs/esm-framework';
import Dispensing from './dispensing.component';

const mockUseSession = vi.mocked(useSession);
const mockUserHasAccess = vi.mocked(userHasAccess);
const mockExtensionSlot = vi.mocked(ExtensionSlot);

function loginWithPrivileges(...privileges: Array<string>) {
  mockUseSession.mockReturnValue({
    authenticated: true,
    sessionId: 'session-id',
    user: { privileges: privileges.map((display) => ({ display })), roles: [] },
  } as unknown as Session);
}

describe('Dispensing page opened by URL', () => {
  beforeEach(() => {
    window.spaBase = '/openmrs/spa';
    window.getOpenmrsSpaBase = () => '/openmrs/spa/';
    vi.mocked(useConfig).mockReturnValue({ leftNavMode: 'collapsed' });
    mockExtensionSlot.mockImplementation(({ name }) => <div>Slot: {name}</div>);
    mockUserHasAccess.mockImplementation((privilege, user) => user.privileges.some((p) => p.display === privilege));
  });

  it('shows dispensing to a user with the dispensing privilege', () => {
    loginWithPrivileges('App: dispensing.dashboard');
    render(<Dispensing />);

    expect(screen.getByText('Slot: dispensing-dashboard-slot')).toBeInTheDocument();
  });

  it('blocks dispensing for a user without the dispensing privilege', () => {
    loginWithPrivileges('Add Patients');
    render(<Dispensing />);

    expect(screen.queryByText('Slot: dispensing-dashboard-slot')).not.toBeInTheDocument();
    expect(screen.getByText("You don't have access to this page")).toBeInTheDocument();
  });
});
