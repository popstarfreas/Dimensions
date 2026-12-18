interface ServerDetails {
    clientCount: number;
    disabled: boolean;
    disabledTimeout: NodeJS.Timeout | null;
    failedConnAttempts: number;
}

export default ServerDetails;